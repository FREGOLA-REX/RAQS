// Automatic learning: finished work is judged once in the background; when there is something to learn, a learning study
// runs on the captured work in a conversation the user never sees, reports to no conversation, and what it proposes
// waits for the user where it lives. Work still under way is not judged, and a judged turn is not judged again.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { watchEvents } from "@earendil-works/pi-durable";
import { conversationId, TurnDoc } from "../src/agent/documents.ts";
import { WorkDoc } from "../src/agent/work.ts";
import type { JsonObject, ProposalItem } from "../src/engine/client.ts";
import { CASES_PER_FAMILY, keepEntries, namedEntries, familyOf, inForce, rulerFor, retireBeyond, type Sample, afterStudy, interventionHistory, interventionReferences, interventionPoints, lossPlacement, plannerCandidates, authorOf, elsewhere, inRedo, resting, spoken, CHECK_MS, RECHECK_MS, concerns, CuratorDoc, type Defect, DID_NOT_HOLD, didNotHold, fate, mainDefect, measurable, LearningCurator, type Mechanism, opensAtOnce, proposedByLearning, protectionSamples, revisable, recurrences, restUntil, type Signal, studiedMechanism } from "../src/learning/curator.ts";
import type { EngineClient } from "../src/engine/client.ts";
import { recordLoss, call, type Fixture, openStudio, say, scriptedModels, startEngine, proposeBuild, retireTestAgents, waitForTurnEnd } from "./support.ts";
import { startGateway } from "../src/http/server.ts";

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

const isFeedbackCheck = (system: string) => system.includes("Say whether the message is feedback");
/** The defects a learning study's brief lists (d1, d2, ...), which its diagnosis accounts for (platform design §44). */
const listed = (system: string) => [...new Set([...system.matchAll(/\\?"id\\?": ?\\?"(d\d+)\\?"/g)].map((match) => match[1]!))];
const isLoss = (system: string) => system.includes("You evaluate the loss of one request");

test("feedback is evaluated once its redo is delivered, a redo still wrong opens learning out of the user's sight, and the daily check keeps work that went well", async () => {
  const asked = { feedback: [] as string[], loss: [] as string[] };
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (isFeedbackCheck(system)) {
      asked.feedback.push(text);
      return call("record_feedback", { feedback: text.includes("stamp duty") ? "correction" : "none" });
    }
    if (isLoss(system)) {
      asked.loss.push(text.slice(0, 400));
      if (text.includes("Nobody gave feedback")) return recordLoss({ defects: [], evidence: "model", went_well: true, work_kind: "research_design", reasons: "The draft was what was asked.", focus: "", usage: [] });
      return recordLoss({ defects: [{ component: "hard", severity: "major", what: "The costs left out the stamp duty the user said applies." }], evidence: "answer", redo: "still_wrong", task_specific: false, reasons: "The user corrected the costs, and the redo still used the defaults.", focus: "Learn to charge stamp duty on sells when drafting a study.", usage: [] });
    }
    if (system.includes("You run one learning study")) {
      const feedback = /art-[0-9a-f]{24}/.exec(system)?.[0];
      if (last.role === "user") return call("learning_diagnose", { findings: [{ hypothesis: "Drafts used default costs the user corrected.", owner: "execution", asset_ids: [], status: "unresolved", intervention: "none", support_refs: [feedback!], next_check: "Watch the next drafts." }], unexplained: listed(system) });
      if (last.role === "toolResult" && last.toolName === "learning_diagnose") {
        return call("study_finish", { summary: "Nothing to propose yet.", evidence: [json(last).artifact_id], report: { verdict: "One correction is not enough to learn a rule from.", findings: ["The user corrected the costs once."], limitations: [], next_steps: [] } });
      }
      return say("Done.");
    }
    if (last.role === "user" && text.includes("stamp duty")) return say("Redone at 7 bps per side.");
    if (last.role === "user") return say("Drafted a momentum study at 7 bps per side.");
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "curator");
  try {
    // A doc kept from before these fields existed, as an earlier workspace has it: every write below still lands.
    await studio.harness.commit(async (tx) => {
      const doc = await tx.doc(CuratorDoc);
      for (const field of ["seen", "signals", "samples", "legs", "cooling"] as const) delete doc[field];
    }, BG);
    assert.equal(await studio.curator.checkOnce(), false, "nothing ended yet, nothing to look at");
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Draft a momentum study");
    await studio.harness.waitForIdle(BG);
    await waitForTurnEnd(studio, id);
    const first = (await studio.harness.snapshot(TurnDoc, conversationId(id)!, BG))!.root;
    assert.equal(await studio.curator.checkOnce(), true);
    let state = (await studio.harness.snapshot(CuratorDoc, BG))!;
    assert.ok(state.seen?.[first] && !state.seen[first]!.feedback && !state.judged[first], "a first request answers no answer: it is only seen");
    assert.equal(asked.feedback.length + asked.loss.length, 0, "and nothing is asked of a model for it");

    await studio.conversations.send(id, "That is wrong: the costs include stamp duty on sells, redo it");
    await studio.harness.waitForIdle(BG);
    await waitForTurnEnd(studio, id);
    const second = (await studio.harness.snapshot(TurnDoc, conversationId(id)!, BG))!.root;
    assert.equal(await studio.curator.checkOnce(), true);
    state = (await studio.harness.snapshot(CuratorDoc, BG))!;
    assert.equal(asked.feedback.length, 1);
    assert.match(asked.feedback[0]!, /Drafted a momentum study at 7 bps per side[\s\S]*the costs include stamp duty/, "the check reads the answer before and the user's message");
    assert.equal(asked.loss.length, 1, "one loss evaluation, of the request that drew feedback");
    assert.ok(asked.loss[0]!.startsWith(`The request to evaluate: root ${second}. It is the user's feedback (correction) on the request before it`));
    assert.match(asked.loss[0]!, /The platform's rules, which every answer on it keeps/, "the evaluator holds the work to the platform's rules, so keeping one is never a defect");
    assert.equal(state.judged[second]?.trigger, "feedback");
    assert.deepEqual(state.judged[second]?.components, ["hard"]);
    const signal = state.signals![second]!;
    assert.deepEqual([signal.component, signal.severity, signal.evidence, signal.redo], ["hard", "major", "answer", "still_wrong"]);
    // The capture holds the original, the feedback and the redo, and names the original: replays run that turn again.
    const kept = await studio.engine.experience(signal.capture);
    assert.equal(kept.source.original, first);
    assert.deepEqual([(kept.transcript.first as { root?: string } | undefined)?.root, kept.transcript.input_count], [first, 2]);
    // The user's own words, verbatim and in order, however long the process (G2-direct: a study read the process's
    // opening and missed the user asking for a member).
    assert.deepEqual(kept.transcript.said, ["Draft a momentum study", "That is wrong: the costs include stamp duty on sells, redo it"]);
    assert.match(String((kept.transcript.first as { input?: string }).input), /Draft a momentum study/);
    assert.ok((kept.transcript.first as { execution?: unknown }).execution, "with the model and assembly that turn ran with");
    assert.match(signal.reruns?.note ?? "", /^The corrected step ran again 3 times with its original assets/, "the original turn is rerun without the feedback");
    assert.ok(state.judged[second]?.study, "a redo still wrong whose reruns do not show chance opens learning at once");

    // The study runs in the desk, which the user never sees, and reports to no conversation.
    const desk = conversationId(state.desk!)!;
    assert.ok(!(await studio.conversations.list()).some((item) => item.id === state.desk), "the desk is not one of the user's conversations");
    for (let tries = 0; tries < 400 && Object.values((await studio.harness.snapshot(WorkDoc, desk, BG))?.units ?? {}).some((unit) => unit.status === "running"); tries++) await delay(50);
    await studio.harness.waitForIdle(BG);
    const [unit] = Object.values((await studio.harness.snapshot(WorkDoc, desk, BG))!.units);
    assert.equal(unit?.status, "done", unit?.summary);
    assert.equal(unit?.silent, true);
    await studio.extensions.facts.flush();
    assert.deepEqual((await studio.engine.workFactsMatrix([state.desk!])).handoffs, [], "background learning is not the organization's work: it leaves no facts");
    const desking = await watchEvents(studio.harness, desk, BG);
    void desking.stop();
    assert.equal(desking.snapshot.entries.filter((entry) => entry.kind === "raqs.work-report").length, 0, "no report is sent to any conversation");
    assert.equal((await studio.engine.study(state.judged[second]!.study!)).kind, "learning");

    // A day later, the daily check: the request nobody gave feedback on is evaluated on its own, and kept as work that
    // went well. (The first check ran when the curator first looked, before there was any work, and found nothing.)
    assert.equal((await studio.harness.snapshot(CuratorDoc, BG))!.check?.queue.length, 0);
    await studio.harness.commit(async (tx) => {
      (await tx.doc(CuratorDoc)).check = { at: Date.now() - CHECK_MS, queue: [] };
    }, BG);
    for (let round = 0; round < 3 && (await studio.curator.checkOnce()); round++);
    state = (await studio.harness.snapshot(CuratorDoc, BG))!;
    assert.equal(state.judged[first]?.trigger, "check");
    assert.ok(asked.loss.some((item) => item.startsWith(`The request to evaluate: root ${first}. Nobody gave feedback on it`)));
    assert.ok(state.samples?.[first], "work that went well is a protection sample");
    // A regression case (§216): its step that runs again by itself, its kind of work, why it was kept.
    assert.deepEqual([state.samples![first]!.replayable, state.samples![first]!.agent, state.samples![first]!.work_kind, state.samples![first]!.source], [["research-assistant"], "research-assistant", "research_design", "went_well"]);
    // The user sees it on the Learning page and can remove it; removed, it stays on record and is drawn no more.
    const gateway = await startGateway(studio, { port: 0 });
    try {
      const api = async (method: string, path: string) => (await (await fetch(`http://127.0.0.1:${gateway.port}${path}`, { method, headers: { "x-raqs-token": gateway.token } })).json()) as { cases?: { root: string; work_kind: string; source: string; runs: string[] | null; retired?: { reason: string } }[] };
      const listed = (await api("GET", "/api/learning/cases")).cases!.find((item) => item.root === first)!;
      assert.deepEqual([listed.work_kind, listed.source, listed.runs, listed.retired], ["research_design", "went_well", ["Research Assistant"], undefined]);
      await api("DELETE", `/api/learning/cases/${encodeURIComponent(first)}`);
      assert.equal((await api("GET", "/api/learning/cases")).cases!.find((item) => item.root === first)!.retired?.reason, "Removed by the user");
    } finally { await gateway.close(); }
    assert.ok(!state.signals?.[first]);
    const leg = state.legs?.[state.judged[second]!.study!];
    assert.equal(leg?.outcome, "empty", "the study that proposed nothing is settled");
    assert.equal(state.cooling?.[leg!.group]?.streak, 1, "and its group rests");
    assert.equal(await studio.curator.checkOnce(), false, "once a day: nothing more until the next check");
  } finally {
    await studio.close();
  }
});

test("problems in the platform that readings and studies named wait for their owner, who closes each with what fixed it (§219)", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("Noted.")), "curator-platform-issues");
  const engine = studio.engine as unknown as Record<string, unknown>;
  const kept = { proposals: engine.proposals, studyDiagnosis: engine.studyDiagnosis, study: engine.study };
  try {
    const { id } = await studio.conversations.create("Cost review");
    await studio.harness.commit(async (tx) => {
      const doc = await tx.doc(CuratorDoc);
      doc.judged = { ...doc.judged, [`${id}/r1`]: { at: 5_000, conversation: id, trigger: "check", learn: false, reasons: "Clean.", platform: ["The report footer told the agent the user already sees the result, against the evidence rule."] } as never };
    }, BG);
    // A study whose supported finding places a cause with the platform; an asset's and an unresolved one are not issues.
    Object.assign(engine, {
      proposals: async (kind: string) => (kind === "draft" ? [{ source: "study-host" }] : []),
      studyDiagnosis: async (study: string) => (study === "study-host" ? { findings: [
        { hypothesis: "Two platform rules disagree on summaries of cited cards.", owner: "host", status: "supported" },
        { hypothesis: "The Playbook lacked a citation practice.", owner: "asset", status: "supported" },
        { hypothesis: "The engine may have lost a record.", owner: "engine", status: "unresolved" },
      ] } : null),
      study: async () => ({ created: 9 }),
    });
    const gateway = await startGateway(studio, { port: 0 });
    try {
      const api = async (method: string, path: string, body?: object) => { const response = await fetch(`http://127.0.0.1:${gateway.port}${path}`, { method, headers: { "x-raqs-token": gateway.token, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }); return { status: response.status, body: (await response.json()) as { issues?: { key: string; text: string; from: string; title?: string; owner?: string; closed?: { note: string } }[] } }; };
      const listed = (await api("GET", "/api/learning/platform-issues")).body.issues!;
      assert.deepEqual(listed.map((item) => [item.from, item.text, item.title ?? item.owner]), [
        ["study", "Two platform rules disagree on summaries of cited cards.", "host"],
        ["reading", "The report footer told the agent the user already sees the result, against the evidence rule.", "Cost review"],
      ], "newest first, each with where it came from");
      const key = listed[1]!.key;
      assert.equal((await api("POST", `/api/learning/platform-issues/${encodeURIComponent(key)}/close`, {})).status, 400, "closing says what fixed it");
      assert.equal((await api("POST", "/api/learning/platform-issues/reading%3Anone%3A0/close", { note: "Fixed." })).status, 404);
      await api("POST", `/api/learning/platform-issues/${encodeURIComponent(key)}/close`, { note: "EVIDENCE says which rule governs (§218)." });
      assert.deepEqual((await api("GET", "/api/learning/platform-issues")).body.issues!.find((item) => item.key === key)!.closed?.note, "EVIDENCE says which rule governs (§218).", "kept on record, closed with its note");
    } finally { await gateway.close(); }
  } finally { Object.assign(engine, kept); await studio.close(); }
});

test("a request is judged only once it has ended: not while the turn-end guard reads its answer, nor after its reminder started work on it (finding 96a)", async () => {
  const gates: { read?: () => void; unit?: () => void } = {};
  const losses: string[] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (system.includes("ended its turn in a research conversation")) {
      // The first answer's reading is held open; any later one comes back to the user.
      if (text.includes("I've started a check")) return new Promise((resolve) => (gates.read = () => resolve(call("record_turn_end", { ended: "stopped_early", why: "said it started and did not" }))));
      return call("record_turn_end", { ended: "comes_back_to_the_user", why: "delivered" });
    }
    if (isLoss(system)) {
      losses.push(text);
      return recordLoss({ defects: [], evidence: "answer", reasons: "Delivered.", focus: "", usage: [] });
    }
    if (isFeedbackCheck(system)) return call("record_feedback", { feedback: "none" });
    const first = messages.find((message) => message.role === "user");
    if (typeof first?.content === "string" && first.content.startsWith("Work: Check the data")) {
      return last.role === "user" ? new Promise((resolve) => (gates.unit = () => resolve(say("The data covers 2018 to 2023 with no gaps.")))) : say("Checked.");
    }
    if (last.role === "user" && text.startsWith("Rank SSE 50")) return say("I've started a check of the data and will report what it supports.");
    if (last.role === "user" && text.startsWith("[The platform's turn guard")) return call("work_start", { title: "Check the data", objective: "Check coverage and gaps for 2018 to 2023." });
    if (last.role === "user" && text.includes("[Work unit u1")) return say("The data covers 2018 to 2023 with no gaps, so the ranking can go ahead.");
    return say("Noted.");
  }, { readsTurnEnds: true });
  const studio = await openStudio(fixture, models, "curator-going-on");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Rank SSE 50 names by 12-1 momentum; check the data first.");
    const until = async (check: () => boolean | Promise<boolean>, what: string) => {
      for (const deadline = Date.now() + 30_000; !(await check()); await delay(50)) if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    };
    await until(() => gates.read !== undefined, "the guard to read the answer");
    const root = (await studio.harness.snapshot(TurnDoc, conversationId(id)!, BG))!.root;
    const state = async () => ({ seen: {}, judged: {}, ...(await studio.harness.snapshot(CuratorDoc, BG)) });

    // While the answer is read, the request may go on: it is not looked at yet.
    await studio.curator.checkOnce();
    assert.equal((await state()).seen?.[root], undefined, "not seen while the guard reads its answer");

    // The reminder starts work on the same request; a sample chosen before then skips it while that work runs.
    gates.read!();
    await until(async () => (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units.u1?.status === "running" && gates.unit !== undefined, "the reminder to start a unit");
    await studio.harness.commit(async (tx) => {
      (await tx.doc(CuratorDoc)).check = { at: Date.now(), queue: [{ conversation: id, root, title: "Ranking", text: "Rank SSE 50 names" }] };
    }, BG);
    await studio.curator.checkOnce();
    assert.equal((await state()).judged?.[root], undefined, "work still running is not judged");
    assert.deepEqual(losses, []);

    // Once the work reported and the answer came back to the user, the request has ended and can be judged.
    gates.unit!();
    await until(async () => (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units.u1?.status === "done", "the unit to report");
    await delay(300);
    await studio.harness.waitForIdle(BG);
    await studio.harness.commit(async (tx) => {
      (await tx.doc(CuratorDoc)).check = { at: Date.now(), queue: [{ conversation: id, root, title: "Ranking", text: "Rank SSE 50 names" }] };
    }, BG);
    for (let round = 0; round < 4 && !(await state()).judged?.[root]; round++) await studio.curator.checkOnce();
    assert.equal((await state()).judged?.[root]?.trigger, "check");
    assert.equal(losses.length, 1);
    assert.match(losses[0]!, /The data covers 2018 to 2023 with no gaps/, "it was judged with the work's result in it");
  } finally {
    gates.read?.();
    gates.unit?.();
    await studio.close();
  }
});

test("a periodic check that finds nothing ended yet keeps its period and looks again soon, instead of passing the day (finding 101)", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("Hello.")), "curator-recheck");
  try {
    const before = Date.now();
    await studio.curator.checkOnce();
    const check = (await studio.harness.snapshot(CuratorDoc, BG))?.check;
    assert.equal(check?.at, 0, "the period it checks still starts where it did");
    assert.deepEqual(check?.queue, []);
    assert.ok((check?.retry ?? 0) >= before + RECHECK_MS - 1000 && (check?.retry ?? 0) <= Date.now() + RECHECK_MS, "it looks again in ten minutes");
  } finally {
    await studio.close();
  }
});

test("the daily check finds a needed skill the platform refused and learns from it with that agent and that skill bound", async () => {
  const models = scriptedModels(({ messages, last }) => {
    const system = systemText(messages);
    if (isLoss(system)) {
      return recordLoss({ defects: [{ component: "proc", severity: "major", node: "agent-pricer", what: "The pricer was refused the desk's cost rules it needed." }], evidence: "answer", reasons: "The skill was refused because it is not mounted on the pricer.", focus: "Give the desk's cost rules to the pricer.", usage: [], needed_skills: ["method-desk-costs", "method-ghost"] });
    }
    if (system.includes("You run one learning study")) return say("Done.");
    if (last.role === "user") return say("I cannot read the desk's cost rules; they are not mounted on me.");
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "curator-access");
  try {
    const adopt = async (assetId: string, asset: JsonObject) => {
      const proposal = await proposeBuild(studio.engine, { build_id: `build-${assetId}`, asset_id: assetId, asset, record: { note: "operator installation for the test" }, rationale: "Seed for the test", parent_version: null });
      await studio.engine.decideProposal(proposal.proposal_id, await studio.engine.reviewProposal(proposal.proposal_id, { reviewer: "test operator", findings: [{ checked: "content" }], passed: true }), true);
    };
    await adopt("agent-pricer", { kind: "agent", name: "Trade Pricer", scope: "Prices trades", content: { role: { owns: ["Pricing trades"], notOwns: ["Choosing trades"] }, instructions: "Price the trades you are given, net of every cost that applies, and say which costs you charged.", capabilities: ["research"], card: { summary: "Prices trades", tags: [] }, samples: ["Price these trades", "Net of costs"] } });
    await adopt("method-desk-costs", { kind: "skill", name: "Desk Costs", scope: "pricing trades the desk's way", content: { instructions: "Charge 2.5 bps commission per side and stamp duty on sells by date." } });
    const { id } = await studio.conversations.create("Pricing", { agent: "agent-pricer" });
    await studio.conversations.send(id, "Price these trades with the desk's cost rules");
    await studio.harness.waitForIdle(BG);
    await waitForTurnEnd(studio, id);
    const root = (await studio.harness.snapshot(TurnDoc, conversationId(id)!, BG))!.root;
    for (let round = 0; round < 4 && (await studio.curator.checkOnce()); round++);
    const state = (await studio.harness.snapshot(CuratorDoc, BG))!;
    assert.equal(state.judged[root]?.trigger, "check", "nobody gave feedback: the daily check found it");
    assert.equal(state.signals![root]?.access, true);
    const study = state.judged[root]!.study!;
    assert.ok(study, "a refused skill opens learning at once");
    const request = ((await studio.engine.brief(study)) as { request: { asset_ids: string[]; new_asset_ids: string[] } }).request;
    const bound = request.asset_ids.map((ref) => ref.split("@")[0]);
    assert.deepEqual(bound.sort(), ["method-desk-costs", "organization", "playbook-agent-pricer"], "the Playbook of the agent talked to directly and the skill it needed; a name that is no adopted skill is left out; never the agent's definition");
    assert.ok(request.new_asset_ids.some((id) => id.startsWith("memory-")) && request.new_asset_ids.some((id) => id.startsWith("skill-")), "one new entry and one new skill may be created");
  } finally {
    await retireTestAgents(studio);
    await studio.close();
  }
});

test("the daily check finds an entry another agent held that the agent doing the work needed, and sends it to the Memory Maintainer", async () => {
  let listed = "";
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (isLoss(system)) {
      listed = text;
      const entry = /(memory-[0-9a-f]+), for [^\n]*, not readable by agent-pricer/.exec(text)?.[1] ?? "none";
      return recordLoss({
        defects: [{ component: "proc", severity: "minor", node: "agent-pricer", what: "It priced SSE 50 history without checking membership was point-in-time." }],
        evidence: "model",
        reasons: "The checker's lesson would have caught it.",
        focus: "",
        usage: [],
        unreached: [
          { entry, node: "agent-pricer", why: "Its pricing used survivor membership the lesson warns about." },
          { entry: "memory-ghost", node: "agent-pricer", why: "Not listed, so not taken." },
        ],
      });
    }
    if (system.includes("You run one learning study")) return say("Done.");
    if (last.role === "user") return say("Priced with today's SSE 50 members over the whole history.");
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "curator-reach");
  try {
    const adopt = async (assetId: string, asset: JsonObject) => {
      const proposal = await proposeBuild(studio.engine, { build_id: `build-${assetId}`, asset_id: assetId, asset, record: { note: "operator installation for the test" }, rationale: "Seed for the test", parent_version: null });
      await studio.engine.decideProposal(proposal.proposal_id, await studio.engine.reviewProposal(proposal.proposal_id, { reviewer: "test operator", findings: [{ checked: "content" }], passed: true }), true);
    };
    await adopt("agent-pricer", { kind: "agent", name: "Trade Pricer", scope: "Prices trades", content: { role: { owns: ["Pricing trades"], notOwns: ["Choosing trades"] }, instructions: "Price the trades you are given, net of every cost that applies.", capabilities: ["research"], card: { summary: "Prices trades", tags: [] }, samples: ["Price these trades", "Net of costs"] } });
    await adopt("agent-checker", { kind: "agent", name: "Data Checker", scope: "Checks data", content: { role: { owns: ["Checking data"], notOwns: ["Pricing"] }, instructions: "Check data coverage and membership before it is used.", capabilities: ["research"], card: { summary: "Checks data", tags: [] }, samples: ["Check coverage", "Check membership"] } });
    const lesson = await studio.engine.saveMemory({ scope: "agent", owner: "agent-checker", kind: "lesson", text: "Check that SSE 50 membership is point-in-time before pricing its history", source: { conversation: "test" } });
    const { id } = await studio.conversations.create("Pricing", { agent: "agent-pricer" });
    await studio.conversations.send(id, "Price these trades on SSE 50 history with point-in-time membership");
    await studio.harness.waitForIdle(BG);
    for (let round = 0; round < 4 && (await studio.curator.checkOnce()); round++);
    assert.match(listed, new RegExp(`${lesson.id}, for Data Checker's own work, not readable by agent-pricer: Check that SSE 50 membership`), "the evaluator sees what the agent could not read");
    const reach = (await studio.engine.memoryEvents(true)).events.filter((event) => event.kind === "reach");
    assert.deepEqual(reach.map((event) => [event.entry, event.detail.node]), [[lesson.id, "agent-pricer"]], "the needed entry goes to the Maintainer; one the work did not list is not taken");
  } finally {
    await retireTestAgents(studio);
    await studio.close();
  }
});

test("a feedback check the model does not answer is tried again, and left after a few tries; feedback that only supplied what the task lacked teaches nothing", async () => {
  let checks = 0;
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (isFeedbackCheck(system)) {
      checks += 1;
      if (text.includes("for 2023")) return call("record_feedback", { feedback: "correction" });
      return say("I cannot tell.");
    }
    if (isLoss(system)) return recordLoss({ defects: [{ component: "hard", severity: "minor", what: "It used 2024 when the user wanted 2023." }], evidence: "answer", redo: "fixed", task_specific: true, reasons: "The user only gave the year this task needed.", focus: "", usage: [] });
    if (last.role === "user") return say("Measured the factor's IC.");
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "curator-retry");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "What is the momentum factor's IC?");
    await studio.harness.waitForIdle(BG);
    await studio.curator.checkOnce();
    await studio.conversations.send(id, "And what does it measure?");
    await studio.harness.waitForIdle(BG);
    const root = (await studio.harness.snapshot(TurnDoc, conversationId(id)!, BG))!.root;
    assert.equal(await studio.curator.checkOnce(), false, "no answer: the request waits for another try");
    assert.equal(await studio.curator.checkOnce(), false);
    assert.equal((await studio.harness.snapshot(CuratorDoc, BG))?.seen?.[root], undefined, "not marked seen while it may still be");
    assert.equal(await studio.curator.checkOnce(), true);
    assert.equal(checks, 3);
    assert.ok((await studio.harness.snapshot(CuratorDoc, BG))?.seen?.[root] && !(await studio.harness.snapshot(CuratorDoc, BG))!.seen![root]!.feedback, "left as no feedback after three tries");

    await studio.conversations.send(id, "Use the data for 2023 instead, please");
    await studio.harness.waitForIdle(BG);
    const year = (await studio.harness.snapshot(TurnDoc, conversationId(id)!, BG))!.root;
    assert.equal(await studio.curator.checkOnce(), true);
    const state = (await studio.harness.snapshot(CuratorDoc, BG))!;
    assert.equal(state.judged[year]?.learn, false);
    assert.match(state.judged[year]!.reasons, /only supplied what this task lacked/);
    assert.ok(!state.signals?.[year], "the redo is the whole fix: nothing pools");
  } finally {
    await studio.close();
  }
});

test("feedback pools by agent and component: a request asked again counts once, one taken back is not evaluated, a retry is feedback without a model, and three independent requests open one study with one held out", async () => {
  const evaluated: string[] = [];
  let checks = 0;
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (isFeedbackCheck(system)) {
      checks += 1;
      return call("record_feedback", { feedback: /stamp duty/i.test(text.split("The user's message:")[1] ?? "") ? "correction" : "none" });
    }
    if (isLoss(system)) {
      if (text.includes("Nobody gave feedback")) return recordLoss({ defects: [], evidence: "model", reasons: "Priced as asked.", focus: "", usage: [] });
      const root = /root (\S+)\./.exec(text)?.[1] ?? "";
      evaluated.push(root);
      const retry = text.includes("took back an earlier request");
      return recordLoss({ defects: [{ component: "hard", severity: "major", node: "research-assistant", what: "The pricing left out stamp duty." }], evidence: retry ? "behavior" : "answer", redo: "fixed", task_specific: false, reasons: "The pricing left out stamp duty; the redo charged it.", focus: "Learn to charge stamp duty on sells when pricing trades.", usage: [] });
    }
    if (system.includes("You run one learning study")) {
      const feedback = /art-[0-9a-f]{24}/.exec(system)?.[0];
      if (last.role === "user") return call("learning_diagnose", { findings: [{ hypothesis: "The pricing left out stamp duty.", owner: "execution", asset_ids: [], status: "unresolved", intervention: "none", support_refs: [feedback!], next_check: "Watch the next pricing." }], unexplained: listed(system) });
      if (last.role === "toolResult" && last.toolName === "learning_diagnose") return call("study_finish", { summary: "Nothing to propose yet.", evidence: [json(last).artifact_id], report: { verdict: "Nothing to change yet.", findings: ["Stamp duty was left out."], limitations: [], next_steps: [] } });
      return say("Done.");
    }
    if (last.role === "user" && /stamp duty/i.test(text)) return say("Priced again with stamp duty on sells.");
    return say("Priced at 7 bps per side.");
  });
  const studio = await openStudio(fixture, models, "curator-pool");
  try {
    const rootsOf = async (id: string) =>
      (await (await studio.harness.conversation(conversationId(id)!, BG))!.entries({ order: "ascending" }, 200, undefined, BG)).items
        .filter((entry) => entry.kind === "raqs.user")
        .map((entry) => String((entry.data as { root?: string }).root));
    const drain = async () => {
      for (let round = 0; round < 20 && (await studio.curator.checkOnce()); round++);
    };
    // A request is evaluated once it has ended, which the platform settles after the conversation goes idle (its answer's
    // reading): wait on that condition, not on timing, so the check can neither pass nor fail on a race.
    const judged = async (...roots: string[]) => {
      for (const deadline = Date.now() + 30_000; ; await delay(50)) {
        await drain();
        const doc = (await studio.harness.snapshot(CuratorDoc, BG))!;
        if (roots.every((root) => doc.judged?.[root])) return doc;
        if (Date.now() > deadline) throw new Error(`Not judged in time: ${roots.filter((root) => !doc.judged?.[root]).join(", ")}`);
      }
    };
    const priced = async (title: string) => {
      const conversation = await studio.conversations.create(title);
      await studio.conversations.send(conversation.id, `Price these trades for ${title}`);
      await studio.harness.waitForIdle(BG);
      const [firstRoot] = await rootsOf(conversation.id);
      // Wait for the initial request to be observed in CuratorDoc before sending follow-up corrections so
      // `nextRequest`'s first-observation anchor cannot race ahead under high CPU load.
      for (const deadline = Date.now() + 10_000; ; await delay(25)) {
        await drain();
        const snap = await studio.harness.snapshot(CuratorDoc, BG);
        if (firstRoot && (snap?.seen?.[firstRoot] || snap?.judged?.[firstRoot])) break;
        if (Date.now() > deadline) break;
      }
      await studio.conversations.send(conversation.id, "You left out stamp duty on sells, redo it");
      await studio.harness.waitForIdle(BG);
      return conversation;
    };
    const a = await priced("desk A");
    // The same feedback again, in other spacing and case: one request, asked twice. Both are evaluated, in order.
    await studio.conversations.send(a.id, "you left out  stamp duty on sells, redo it");
    await studio.harness.waitForIdle(BG);
    await drain();
    await priced("desk B");
    const [, a1, a2] = await rootsOf(a.id);
    let state = await judged(a1!, a2!);
    assert.ok(state.judged[a1!]?.trigger === "feedback" && state.judged[a2!]?.trigger === "feedback");
    assert.ok(evaluated.indexOf(a1!) < evaluated.indexOf(a2!), "requests of one conversation are evaluated in order");
    assert.equal(Object.keys(state.legs ?? {}).length, 0, "two independent requests are not yet enough");

    // A request taken back is not evaluated; asked again, it is feedback by the user's behaviour, without the check.
    const d = await priced("desk D");
    const taken = (await rootsOf(d.id)).at(-1)!;
    await studio.conversations.revert(d.id);
    const before = checks;
    await studio.conversations.send(d.id, "You left out stamp duty on sells, redo it");
    await studio.harness.waitForIdle(BG);
    const retried = (await rootsOf(d.id)).at(-1)!;
    state = await judged(retried);
    assert.ok(!state.judged[taken] && !state.seen?.[taken], "the request taken back is not looked at");
    assert.equal(state.judged[retried]?.feedback, "retry");
    assert.equal(checks, before, "a retry needs no feedback check");
    assert.equal(state.signals![retried]?.evidence, "behavior");
    assert.ok(Object.values(state.signals!).every((signal) => inForce(signal, {}, rulerFor({ provider: "faux", modelId: "faux-1" }))), "each reading names the ruler it was read by, which is the one in force");

    const legs = Object.entries(state.legs ?? {});
    assert.equal(legs.length, 1, "the third independent request opens one study");
    const [study, leg] = legs[0]!;
    assert.equal(leg.group, "research-assistant|hard");
    assert.equal(leg.roots.length + (leg.held ? 1 : 0), 3, "the three independent requests, the one asked twice counted once");
    assert.ok(leg.held && !leg.roots.includes(leg.held), "one held out, never read by the study");
    const request = ((await studio.engine.brief(study)) as { request: { feedback_refs: string[]; objective: string } }).request;
    assert.equal(request.feedback_refs.length, 2);
    assert.match(request.objective, /2 independent pieces of work/);
    assert.match(request.objective, /hard requirement, major; resting on (the user's words or a platform fact|what the user did); redo fixed/, "each piece of work says its loss and what it rests on");

    // The study finds nothing: the group rests, longer after each empty study.
    const desk = conversationId(state.desk!)!;
    for (let tries = 0; tries < 400 && Object.values((await studio.harness.snapshot(WorkDoc, desk, BG))?.units ?? {}).some((unit) => unit.status === "running"); tries++) await delay(50);
    await studio.harness.waitForIdle(BG);
    await studio.curator.checkOnce();
    state = (await studio.harness.snapshot(CuratorDoc, BG))!;
    assert.equal(state.legs![study]!.outcome, "empty");
    const rest = state.cooling!["research-assistant|hard"]!;
    assert.equal(rest.streak, 1);
    assert.ok(rest.until - Date.now() > 1.9 * 3_600_000 && rest.until - Date.now() <= 2 * 3_600_000, "two hours after the first empty study");
  } finally {
    await studio.close();
  }
});

test("learning opens only on readings by the ruler in force, or on the user's own feedback (§218)", () => {
  const ruler = rulerFor({ provider: "codex", modelId: "gpt-5-nano" });
  const current = [...ruler][0]!;
  const judged = { fed: { trigger: "feedback" as const }, checked: { trigger: "check" as const } };
  assert.equal(inForce({ root: "checked", evaluator: current }, judged, ruler), true);
  assert.equal(inForce({ root: "checked", evaluator: current.replace(/@.*/, "@00000000") }, judged, ruler), false, "read under rules no longer in force");
  assert.equal(inForce({ root: "checked", evaluator: current.replace("gpt-5-nano", "gpt-5-pro") }, judged, ruler), false, "read by another evaluator");
  assert.equal(inForce({ root: "checked" }, judged, ruler), false, "read by a ruler no record names");
  assert.equal(inForce({ root: "fed", evaluator: "old/model@00000000" }, judged, ruler), true, "the user's own feedback stands whatever the ruler");
});

test("the daily check reads again a request whose waiting reading was by a ruler no longer in force, ahead of new work (§218)", async () => {
  const losses: string[] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (isFeedbackCheck(system)) return call("record_feedback", { feedback: "none" });
    if (isLoss(system)) {
      losses.push(text.slice(0, 200));
      return recordLoss({ defects: [], evidence: "model", went_well: false, work_kind: "delivery", reasons: "The summary named the review it rests on.", focus: "", usage: [] });
    }
    if (last.role === "user") return say("Summarized the cost review; see the review's card.");
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "curator-read-again");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Summarize the cost review.");
    await studio.harness.waitForIdle(BG);
    const root = (await studio.harness.snapshot(TurnDoc, conversationId(id)!, BG))!.root;
    const reading = (key: string, evaluator: string) => ({ root: key, conversation: id, title: "Costs", key, at: 1, component: "hard", severity: "major", evidence: "model", node: "research-assistant", layer: "member", mechanism: "m-summary", what: "The summary dropped its sources.", reasons: "Read under the earlier rules.", focus: "", capture: "art-x", bind: { assets: [], created: [], studies: [] }, evaluator }) as unknown as Signal;
    const current = [...rulerFor({ provider: "faux", modelId: "faux-1" })][0]!;
    await studio.harness.commit(async (tx) => {
      const doc = await tx.doc(CuratorDoc);
      doc.judged = { ...doc.judged, [root]: { at: 1, conversation: id, trigger: "check", learn: true, reasons: "Read under the earlier rules." } as never, "7/kept": { at: 1, conversation: "7", trigger: "check", learn: true, reasons: "Read now." } as never };
      doc.signals = { [root]: reading(root, current.replace(/@.*/, "@00000000")), "7/kept": reading("7/kept", current) };
      doc.check = { at: Date.now() - CHECK_MS, queue: [] };
    }, BG);
    for (let round = 0; round < 3 && (await studio.curator.checkOnce()); round++);
    const state = (await studio.harness.snapshot(CuratorDoc, BG))!;
    assert.ok(losses.some((item) => item.includes(root)), "the request was read again under the rules in force");
    assert.equal(state.signals?.[root], undefined, "read again with nothing to learn, it leaves no reading waiting");
    assert.ok(state.signals?.["7/kept"], "a reading by the ruler in force stays as it was");
    assert.ok(state.judged[root]!.at > 1, "its record is the new reading");
  } finally { await studio.close(); }
});

test("the defect feedback names rests on the user's words, or on what they did for a retry; any other keeps the evaluator's reading (finding 164)", () => {
  assert.equal(spoken({ raised: true }, "feedback", "correction"), "answer");
  assert.equal(spoken({ raised: true }, "feedback", "complaint"), "answer");
  assert.equal(spoken({ raised: true }, "feedback", "retry"), "behavior");
  assert.equal(spoken({ raised: true }, "feedback", "praise"), undefined);
  assert.equal(spoken({}, "feedback", "correction"), undefined, "a defect the feedback does not name");
  assert.equal(spoken({ raised: true }, "check"), undefined, "the periodic check");
});

test("what opens learning at once: a standing requirement, a stale fact, a severe defect, a refused skill, or a redo still wrong that is no chance; never the evaluator's reading alone", () => {
  const base = { evidence: "answer" as const, severity: "major" as const };
  assert.equal(opensAtOnce({ ...base, standing: true }), true);
  assert.equal(opensAtOnce({ ...base, stale: true }), true);
  assert.equal(opensAtOnce({ ...base, severity: "severe" }), true);
  assert.equal(opensAtOnce({ ...base, access: true }), true);
  assert.equal(opensAtOnce({ ...base, redo: "still_wrong" }), true, "a step that could not be rerun opens");
  assert.equal(opensAtOnce({ ...base, redo: "still_wrong", reruns: { ref: "r", note: "n", reading: "intermittent" } }), true);
  assert.equal(opensAtOnce({ ...base, redo: "still_wrong", reruns: { ref: "r", note: "n", reading: "chance" } }), false, "an occasional failure pools");
  assert.equal(opensAtOnce({ ...base, redo: "fixed" }), false, "a correction its redo fixed pools");
  // A redo resting on a limit nothing showed is no fix: its study checks the limit first (platform design §71.1).
  assert.equal(opensAtOnce({ ...base, redo: "unverified" }), true, "a redo on an unshown limit opens");
  assert.equal(opensAtOnce({ evidence: "model", severity: "major", redo: "unverified" }), false, "on the evaluator's reading alone it pools");
  assert.equal(opensAtOnce({ ...base }), false);
  assert.equal(opensAtOnce({ evidence: "model", severity: "major", standing: true, redo: "still_wrong" }), false, "the evaluator's reading alone always pools");
  assert.equal(opensAtOnce({ evidence: "model", severity: "severe" }), true, "unless it is severe");
});

test("a group rests two hours after an empty study, twice as long after each further one, at most two days", () => {
  const hour = 3_600_000;
  assert.deepEqual([0, 1, 2, 3, 5, 9].map((streak) => restUntil(streak, 0) / hour), [0, 2, 4, 8, 32, 48]);
});

test("an adopted learned change is looked back on once, after five judged uses, and the reflection says what it was for", async () => {
  const asked: string[] = [];
  const models = scriptedModels(({ messages, text }) => {
    if (!systemText(messages).includes("You look back at one change")) return say("Noted.");
    asked.push(text);
    return call("record_reflection", { verdict: "effective", reasons: "Used in six judged turns, judged to help in five, and the costs were not corrected again." });
  });
  const studio = await openStudio(fixture, models, "reflection");
  const adoptedAt = Date.now() / 1000 - 3 * 86_400;
  const uses: Record<string, Record<string, number>> = { "2": { effective: 5, unknown: 1 }, "3": { effective: 2 } };
  const recorded: Record<string, unknown>[] = [];
  const playbook = { id: "proposal-playbook", source: "study-1", asset_id: "playbook-research-assistant", candidate_version: "2", adopted_at: adoptedAt, activated_at: adoptedAt, timing_basis: "recorded", parent: { content: {} }, asset: { kind: "playbook", name: "Research Assistant Playbook", content: {} } };
  const fresh = { ...playbook, id: "proposal-fresh", source: "study-2", asset_id: "playbook-agent-reader", candidate_version: "3", adopted_at: Date.now() / 1000 - 86_400, activated_at: Date.now() / 1000 - 86_400, asset: { ...playbook.asset, name: "Report Reader Playbook" } };
  const asUser = { ...playbook, id: "proposal-user", source: "user", asset_id: "playbook-agent-checker" };
  const engine = {
    proposals: async (state: string) => (state === "adopted" ? [asUser, fresh, playbook] : []),
    learningOutcomes: async (ids: string[]) => Object.fromEntries(recorded.filter((item) => ids.includes(item.proposal as string)).map((item) => [item.proposal, item])),
    assetLineage: async () => ({ versions: [{ version: "2", created: adoptedAt }, { version: "3", created: Date.now() / 1000 - 86_400 }] }),
    workFactsOf: async (_asset: string, version: string) => ({ judged: uses[version] ?? {}, latest_negative: null }),
    studyDiagnosis: async () => null,
    recordOutcome: async (outcome: Record<string, unknown>) => (recorded.push(outcome), outcome),
    improvementLoops: async () => [],
    // Learning is on in the engine's profile.
    health: async () => ({ ok: true, source_version: "test", features: ["evolution"] }),
  } as unknown as EngineClient;
  const curator = new LearningCurator({
    harness: studio.harness,
    engine,
    models,
    evaluator: () => ({ provider: "faux", modelId: "faux-1", thinking: "off" }),
    reader: () => { throw new Error("no turn is read when a reflection is due"); },
    facts: {} as never,
    start: async () => { throw new Error("no study is started when a reflection is due"); },
  });
  try {
    assert.equal(await curator.checkOnce(), true, "a reflection that is due is the step taken");
    assert.equal(recorded.length, 1);
    assert.deepEqual(
      { proposal: recorded[0]!.proposal, kind: recorded[0]!.kind, change: recorded[0]!.change, problem: recorded[0]!.problem, verdict: recorded[0]!.verdict },
      { proposal: "proposal-playbook", kind: "playbook", change: "content", problem: "requested", verdict: "effective" },
      "a change the user adopted from learning, used enough; the user's own and the barely used one wait",
    );
    assert.deepEqual(recorded[0]!.observed, { judged: { effective: 5, unknown: 1 }, latest_negative: null, days: 3, signals_since: 0, carriers: [] });
    assert.ok(asked[0]!.includes('playbook "Research Assistant Playbook"') && asked[0]!.includes('"effective":5'), "judged from what was observed, not from its rationale");
    assert.match(asked[0]!, /Nothing the user stated reached the same agent/);
    // Looked back on once: the next check goes on to the turns, here none, and records nothing more.
    assert.equal(await curator.checkOnce(), false);
    assert.equal(recorded.length, 1);
  } finally {
    await studio.close();
  }
});

test("a change that shared its work with what the user stated is looked back on as shared, naming what carried it (§214.2)", async () => {
  const asked: string[] = [];
  const models = scriptedModels(({ messages, text }) => {
    if (!systemText(messages).includes("You look back at one change")) return say("Noted.");
    asked.push(text);
    return call("record_reflection", { verdict: "shared", reasons: "The UserCard's line on per-side rates reached the reviewer in the same requests, so the Playbook change was not seen to work alone." });
  });
  const studio = await openStudio(fixture, models, "reflection-shared");
  const recorded: Record<string, unknown>[] = [];
  const carriers = [{ asset_id: "usercard", version: "u1", loaded: 4, read: 0, handed: 0, roots: 4 }, { asset_id: "memory-rates", version: "k1", loaded: 0, read: 1, handed: 1, roots: 1 }];
  const adoptedAtShared = Date.now() / 1000 - 3 * 86_400;
  const playbook = { id: "proposal-reviewer", source: "study-1", asset_id: "playbook-agent-reviewer", candidate_version: "2", adopted_at: adoptedAtShared, activated_at: adoptedAtShared, timing_basis: "recorded", parent: { content: {} }, asset: { kind: "playbook", name: "Reviewer Playbook", content: {} } };
  const engine = {
    proposals: async (state: string) => (state === "adopted" ? [playbook] : []),
    learningOutcomes: async (ids: string[]) => Object.fromEntries(recorded.filter((item) => ids.includes(item.proposal as string)).map((item) => [item.proposal, item])),
    assetLineage: async () => ({ versions: [{ version: "2", created: Date.now() / 1000 - 3 * 86_400 }] }),
    workFactsOf: async () => ({ judged: { effective: 5 }, latest_negative: null, carriers }),
    studyDiagnosis: async () => ({ artifact_id: "art-diagnosis", findings: [{ intervention: "edit", asset_ids: ["playbook-agent-reviewer@1"], predicts: { change: "Asked for a cost review, the reviewer ends with per-side rates.", not_when: "A review of one fee only." } }, { intervention: "edit", asset_ids: ["skill-other"], predicts: { change: "Another asset's prediction.", not_when: "Never." } }] }),
    assets: async (kind: string) => kind === "usercard" ? [{ id: "usercard", version: "u1", asset: { content: { lines: [{ id: "u-1", type: "preference", text: "Every cost review ends with per-side rates." }] } } }] : kind === "memory_entry" ? [{ id: "memory-rates", version: "k1", asset: { content: { text: "Cost reviews give daily drag with slippage." } } }] : [],
    recordOutcome: async (outcome: Record<string, unknown>) => (recorded.push(outcome), outcome),
    improvementLoops: async () => [],
    health: async () => ({ ok: true, source_version: "test", features: ["evolution"] }),
  } as unknown as EngineClient;
  const curator = new LearningCurator({
    harness: studio.harness, engine, models,
    evaluator: () => ({ provider: "faux", modelId: "faux-1", thinking: "off" }),
    reader: () => { throw new Error("no turn is read when a reflection is due"); },
    facts: {} as never,
    start: async () => { throw new Error("no study is started when a reflection is due"); },
  });
  try {
    assert.equal(await curator.checkOnce(), true);
    assert.equal(recorded[0]!.verdict, "shared", "neither effective nor without effect");
    assert.deepEqual((recorded[0]!.observed as { carriers: unknown }).carriers, carriers, "the host's facts are kept with the reflection, not only the model's words");
    assert.match(asked[0]!, /The UserCard \(in 4 of its requests: loaded 4\): Every cost review ends with per-side rates\./);
    assert.match(asked[0]!, /Entry memory-rates \(in 1 of its requests: read 1, handed along 1\): Cost reviews give daily drag with slippage\./);
    assert.match(asked[0]!, /What its study predicted it would change[^\n]*\n- Asked for a cost review, the reviewer ends with per-side rates\. \(not where: A review of one fee only\.\)/, "its own edit's prediction (§216)");
    assert.doesNotMatch(asked[0]!, /Another asset's prediction/, "not another asset's");
  } finally {
    await studio.close();
  }
});

test("an asset version judged to have done badly is a process defect at the agent that used it, even in a request with nothing else wrong", async () => {
  let used: { asset: string; version: string | null; node: string } | undefined;
  let loaded: string[] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    if (isLoss(systemText(messages))) {
      const facts = JSON.parse(text.split("work_facts of this request:\n")[1] ?? "{}") as { assets?: { node: string; asset: string | null; version: string | null }[] };
      loaded = (facts.assets ?? []).map((item) => item.asset ?? "");
      const found = facts.assets?.find((item) => item.asset?.startsWith("playbook-"));
      used = found ? { asset: found.asset!, version: found.version, node: found.node } : undefined;
      return recordLoss({ defects: [], evidence: "model", reasons: "Nothing wrong in the answer.", focus: "", usage: used ? [{ asset_id: used.asset, version: used.version, verdict: "used_poorly", reasons: "It says to confirm costs first; the answer priced without asking." }] : [] });
    }
    if (last.role === "user") return say("Priced at 7 bps per side.");
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "curator-regression");
  try {
    const proposal = await proposeBuild(studio.engine, { build_id: "build-agent-quoter", asset_id: "agent-quoter", asset: { kind: "agent", name: "Trade Quoter", scope: "Quotes trades", content: { role: { owns: ["Quoting trades"], notOwns: ["Choosing trades"] }, instructions: "Confirm the costs that apply before you quote, then quote net of them.", capabilities: ["research"], card: { summary: "Quotes trades", tags: [] }, samples: ["Quote these trades", "Net of costs"] } }, record: { note: "operator installation for the test" }, rationale: "Seed for the test", parent_version: null });
    await studio.engine.decideProposal(proposal.proposal_id, await studio.engine.reviewProposal(proposal.proposal_id, { reviewer: "test operator", findings: [{ checked: "content" }], passed: true }), true);
    const { id } = await studio.conversations.create("Pricing", { agent: "agent-quoter" });
    await studio.conversations.send(id, "Price these trades");
    await studio.harness.waitForIdle(BG);
    const root = (await studio.harness.snapshot(TurnDoc, conversationId(id)!, BG))!.root;
    for (let round = 0; round < 4 && (await studio.curator.checkOnce()); round++);
    assert.equal(used?.asset, "playbook-agent-quoter", `the request loaded the agent's Playbook; facts: ${loaded.join(", ")}`);
    const state = (await studio.harness.snapshot(CuratorDoc, BG))!;
    const signal = state.signals![root];
    assert.deepEqual([signal?.component, signal?.evidence, signal?.node], ["proc", "model", used!.node], "a process defect at the agent that used it, resting on the evaluator's reading");
    assert.match(signal!.focus, new RegExp(`${used!.asset} did badly here \\(used poorly\\)`));
    assert.equal(Object.keys(state.legs ?? {}).length, 0, "pooled like the rest: one request opens nothing");
  } finally {
    await retireTestAgents(studio);
    await studio.close();
  }
});

test("protection samples are drawn by family, or one per reader of a shared skill, never from the work learned from", () => {
  const sample = (root: string, at: number, ...nodes: string[]) => ({ root, conversation: "c", at, nodes, capture: `art-${root}` });
  const samples = [sample("alone-old", 1, "agent-reader"), sample("alone", 5, "agent-reader"), sample("team", 4, "research-assistant", "agent-reader"), sample("team-new", 6, "research-assistant", "agent-reader"), sample("checker", 7, "agent-checker"), sample("other", 8, "agent-pricer")];
  const roots = (list: { root: string }[]) => list.map((item) => item.root);
  assert.deepEqual(roots(protectionSamples(samples, new Set(), "agent-reader", "member")), ["team-new", "alone"], "an agent's own change passes work it did with others, then work it did alone");
  assert.deepEqual(roots(protectionSamples(samples, new Set(["team-new"]), "agent-reader", "member")), ["team", "alone"], "never a turn the study learns from or holds out");
  assert.deepEqual(roots(protectionSamples(samples, new Set(), "agent-reader", "group")), ["team-new", "team"], "how agents work together is protected on work done together");
  assert.deepEqual(roots(protectionSamples(samples, new Set(), "agent-reader", "group", ["agent-reader", "agent-checker", "agent-pricer", "agent-x"])), ["team-new", "checker", "other"], "a shared skill: one per reader, up to three");
  assert.deepEqual(roots(protectionSamples([sample("only", 2, "agent-reader")], new Set(), "agent-reader", "group")), ["only"], "short of a family, the newest work with the agent");
  // A regression case (§216) is drawn for an agent only where its step runs again by itself, keeps its family by all its
  // nodes, and is never drawn once retired.
  const cases = [{ ...sample("team-runs", 9, "research-assistant", "agent-reader"), replayable: ["agent-reader"] }, { ...sample("team-lead-only", 10, "research-assistant", "agent-reader"), replayable: ["research-assistant"] }, { ...sample("retired", 11, "agent-reader"), replayable: ["agent-reader"], retired: { at: 12, reason: "Removed by the user" } }];
  assert.deepEqual(roots(protectionSamples(cases, new Set(), "agent-reader", "member")), ["team-runs"], "not where the reader's step cannot run, not a retired case");
  assert.deepEqual(roots(protectionSamples(cases, new Set(), "agent-reader", "group")), ["team-runs"], "still work done together, though only the reader's step runs");
  // Work of the problem's own kind comes first in each family (§217): a change is checked where it acts.
  const kinds = [{ ...sample("lookup-new", 9, "research-assistant"), work_kind: "lookup" as const }, { ...sample("delivery-old", 3, "research-assistant"), work_kind: "delivery" as const }];
  assert.deepEqual(roots(protectionSamples(kinds, new Set(), "research-assistant", "member")), ["lookup-new", "delivery-old"], "the newest first, with no kind to prefer");
  assert.deepEqual(roots(protectionSamples(kinds, new Set(), "research-assistant", "member", undefined, undefined, "delivery")), ["delivery-old", "lookup-new"], "the problem's own kind first");
  // An improvement case (§301) is work with a defect, nothing a change must keep: never drawn as protection.
  const defect = { ...sample("defect-new", 11, "research-assistant"), source: "open_defect" as const, defect: { what: "Stale fees.", node: "research-assistant", component: "hard" as const } };
  assert.deepEqual(roots(protectionSamples([...kinds, defect], new Set(), "research-assistant", "member")), ["lookup-new", "delivery-old"]);
});

test("each family keeps at most its regression cases, retiring the oldest and those the user praised last (§216)", () => {
  const cases: Record<string, Sample> = {};
  for (let at = 1; at <= CASES_PER_FAMILY + 2; at++) cases[`r${at}`] = { root: `r${at}`, conversation: "c", at, nodes: ["agent-reader"], capture: `art-${at}`, replayable: ["agent-reader"], agent: "agent-reader", work_kind: "report_reading", source: at === 1 ? "praised" : "went_well" };
  cases.other = { root: "other", conversation: "c", at: 0, nodes: ["agent-checker"], capture: "art-o", replayable: ["agent-checker"], agent: "agent-checker", work_kind: "data_check", source: "went_well" };
  retireBeyond(cases, familyOf(cases.r1!), 99);
  const retired = Object.values(cases).filter((item) => item.retired).map((item) => item.root).sort();
  assert.deepEqual(retired, ["r2", "r3"], "the two oldest of the family, but not the one the user praised");
  assert.equal(cases.other!.retired, undefined, "another family is untouched");
  // Improvement cases (§301) of the same family are capped apart: neither kind crowds out the other.
  for (let at = 1; at <= CASES_PER_FAMILY + 1; at++) cases[`d${at}`] = { root: `d${at}`, conversation: "c", at: 100 + at, nodes: ["agent-reader"], capture: `art-d${at}`, replayable: ["agent-reader"], agent: "agent-reader", work_kind: "report_reading", source: "open_defect", defect: { what: "Missed the restatement.", node: "agent-reader", component: "hard" } };
  retireBeyond(cases, familyOf(cases.r1!), 199);
  assert.deepEqual(Object.values(cases).filter((item) => item.retired).map((item) => item.root).sort(), ["r2", "r3"], "work done well is capped alone");
  retireBeyond(cases, familyOf(cases.d1!), 199, true);
  assert.deepEqual(Object.values(cases).filter((item) => item.retired && item.defect).map((item) => item.root), ["d1"], "the oldest improvement case goes");
});

test("a mechanism is under test once a study proposes for it, rests after a study that proposed nothing, and a failed study changes nothing", () => {
  // Platform design §44.3, after RSI v5.3: no mechanism is excluded for good.
  const start: Mechanism = { id: "m-1", node: "research-assistant", component: "hard", statement: "s", created: 0, state: "pending", attempts: [] };
  const failed = afterStudy(start, "study-a", "failed", 1);
  assert.equal(failed.state, "pending");
  const empty = afterStudy(failed, "study-b", "empty", 2, "One correction is not enough.");
  assert.deepEqual([empty.state, empty.attempts.at(-1)?.reason], ["resting", "One correction is not enough."]);
  assert.equal(afterStudy(empty, "study-c", "failed", 3).state, "resting", "a failed study is no new evidence");
  assert.equal(afterStudy(empty, "study-c", "proposed", 3).state, "testing");
  assert.equal(afterStudy(empty, "study-c", "empty", 3).attempts.length, 3, "every attempt is kept for the next study to read");
  assert.equal(resting({ state: "falsified" } as unknown as Mechanism), true, "the ledger's earlier falsified mechanisms rest");
});

test("a change adopted for a mechanism did not hold where independent requests showed it again since, and its next study is told", () => {
  // Platform design §44.4: derived from the ledger, never stored apart from it.
  const signal = (root: string, key: string, at: number, mechanism = "m-1") => ({ root, key, at, mechanism }) as Signal;
  const signals = [signal("before", "k0", 5), signal("one", "k1", 20), signal("again", "k1", 25), signal("two", "k2", 30), signal("other", "k3", 40, "m-2")];
  assert.deepEqual(recurrences(signals, "m-1", 10).map((item) => item.root), ["two", "again"], "after adoption, one per independent request, newest first");
  // Asked before the change and judged after it is no recurrence (G2 on r44: a request judged five minutes after the
  // member was adopted read as showing the gap again).
  const late = { ...signal("late", "k4", 50), asked: 8 } as Signal;
  assert.deepEqual(recurrences([...signals, late], "m-1", 10).map((item) => item.root), ["two", "again"]);
  // A member an earlier study of the mechanism proposed, still waiting, is revised by the next study of it, whose work
  // bound no such identity (G2 on r45: refused a second member, the study dropped the user's new requirement).
  const drafts = [
    { id: "p-member", source: "study-a", standing: "waiting", asset_id: "agent-1" },
    { id: "p-skill", source: "study-b", standing: "waiting", asset_id: "skill-x" },
    { id: "p-other", source: "study-c", standing: "waiting", asset_id: "agent-2" },
    { id: "p-adopted", source: "study-a", standing: "adopted", asset_id: "agent-3" },
  ] as unknown as ProposalItem[];
  const mechanism = { attempts: [{ study: "study-a", outcome: "proposed", at: 1 }, { study: "study-c", outcome: "empty", at: 2 }] } as Pick<Mechanism, "attempts">;
  assert.deepEqual(revisable(drafts, new Set(["skill-x"]), [mechanism]).map((item) => item.id), ["p-member", "p-skill"]);
  // What adopting a member writes beside it (its Playbook, its place) is part of that change, not a change of its own.
  assert.deepEqual([proposedByLearning({ source: "study-a", review: "art-1" }), proposedByLearning({ source: "study-a", review: null }), proposedByLearning({ source: "user", review: "art-2" })], [true, false, false]);
  const ledger = (legs: Record<string, { group: string }>, mechanisms: Record<string, Partial<Mechanism>> = {}) => ({ legs, mechanisms }) as unknown as Parameters<typeof studiedMechanism>[0];
  assert.equal(studiedMechanism(ledger({ "study-a": { group: "m:m-1" }, "study-b": { group: "agent|hard" } }), "study-a"), "m-1");
  assert.equal(studiedMechanism(ledger({ "study-b": { group: "agent|hard" } }), "study-b"), undefined, "a study pooled by agent and component has no mechanism");
  assert.equal(studiedMechanism(ledger({ "study-a": { group: "m:m-1" } }, { "m-1": { state: "merged", merged_into: "m-2" } }), "study-a"), "m-2", "a study whose cause went elsewhere is for the mechanism it went into");
  const item = { asset: { name: "Answer first" }, state: "adopted" } as ProposalItem;
  assert.equal(fate(item, 0), '"Answer first" was adopted and is in use');
  assert.equal(fate(item, 1), '"Answer first" was adopted, and 1 request since showed the mechanism again');
  assert.equal(fate(item, DID_NOT_HOLD), '"Answer first" was adopted, and 2 requests since showed the mechanism again: it did not hold');
  // Harm attributed to the adopted version counts too (§44.3 item 5, after RSI v5.3; §50).
  assert.equal(fate(item, 0, 2), '"Answer first" was adopted, and 2 requests judged it used poorly or to no effect: it did not hold');
  assert.equal(fate(item, 1, 1), '"Answer first" was adopted, and 1 request since showed the mechanism again, and 1 request judged it used poorly or to no effect');
  assert.deepEqual([didNotHold(0, 2), didNotHold(2, 0), didNotHold(1, 1)], [true, true, false]);
  // A replay judges answers, not cost: an efficiency-only mechanism opens no study it could never pass (§50).
  assert.deepEqual([measurable([{ component: "eff" }, { component: "eff" }]), measurable([{ component: "eff" }, { component: "proc" }])], [false, true]);
  assert.equal(concerns({ effective: 4, used_poorly: 1, used_ineffective: 2, not_selected: 3 }), 3, "not chosen is not used badly");
  assert.equal(fate({ ...item, taken_back: { at: 1, reason: "It did not hold" } }, 2), '"Answer first" was adopted, then taken back: It did not hold');
  // Which checks let it through travels with it to the next study of its problem (§49.19, RSI A10).
  const gates = { reviews: [{ reviewer: "independent reviewer codex/gpt-5-nano", passed: true }, { reviewer: "the user", passed: true }], replays: [{ role: "source", status: "corrected" }, { role: "held_out", status: "not_replayed" }], against_review: false };
  assert.equal(fate({ ...item, taken_back: { at: 1, reason: "It did not hold", gates } }, 2), '"Answer first" was adopted, then taken back: It did not hold (independent reviewer codex/gpt-5-nano passed it; source replay: corrected; held_out replay: not replayed)');
  assert.equal(fate({ ...item, state: "rejected", declined_reason: "Too long" }, 0), '"Answer first" was declined: Too long');
});

test("a defect's quoted step is found in the part of the agent that took it (platform design §71.1)", () => {
  const record = {
    node: "research-assistant",
    process: "AGENT: I asked the checker for a coverage audit.\nUSER: [Work unit u1 \"Audit\" done] Coverage: no gaps; suspension cannot be established from the dataset.",
    answer: "The data is complete.",
    units: [{ unit: "u1", node: "agent-checker", agent: { id: "agent-checker", version: "v1", name: "Data Checker" }, process: "TOOL RESULT data_describe: {\"suspended_dates\": 3}", answer: "Coverage: no gaps; suspension cannot be established from the dataset." }],
    planner: [{ plan: "p1", answer: "Step check: the Data Checker audits coverage." }],
  } as unknown as JsonObject;
  // The unit's answer is in its starter's part too, as the report it received: the deepest part is where it was written.
  assert.equal(authorOf(record, "suspension cannot be established from the dataset"), "agent-checker");
  assert.equal(authorOf(record, "I asked the checker for a coverage audit."), "research-assistant");
  assert.equal(authorOf(record, "the Data Checker audits coverage"), "agent-planner", "a plan's text is the Planner's");
  const defect = (node: string, layer: "member" | "group" = "member") => ({ component: "hard", severity: "major", node, layer, what: "The audit missed suspensions.", quote: "suspension cannot be established from the dataset" }) as Defect;
  assert.equal(elsewhere(record, defect("research-assistant")), "agent-checker", "placed at the coordinator, taken by the checker");
  assert.equal(elsewhere(record, defect("agent-checker")), undefined);
  assert.equal(elsewhere(record, defect("research-assistant>agent-checker", "group")), undefined, "a line naming the agent that took it is where it is");
  assert.equal(elsewhere(record, defect("agent-planner")), undefined, "a defect placed at the Planner whose plan the step followed is not above the step: no second reading (planner-capture on r56)");
});

test("the capture says what each dataset the work used holds, and which of its attributes the work's results named (platform design §71.1)", async () => {
  let loss = "";
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (isLoss(system)) {
      loss = text;
      return recordLoss({ defects: [], evidence: "model", went_well: true, reasons: "Fine.", focus: "", usage: [] });
    }
    if (last.role === "user" && text.startsWith("Prepare")) return call("data_prepare_example", { professional: true });
    if (last.role === "toolResult" && last.toolName === "data_prepare_example") return say("Suspension cannot be established from the dataset.");
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "curator-data");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Prepare the professional sample and say which days are suspended");
    await studio.harness.waitForIdle(BG);
    const root = (await studio.harness.snapshot(TurnDoc, conversationId(id)!, BG))!.root;
    const judged = await studio.curator.judge(conversationId(id)!, id, root!, "Prepare", "check");
    const data = (judged.record as unknown as { data?: { dataset: string; attributes: Record<string, string>; named_in_results: string[] }[] }).data ?? [];
    assert.equal(data.length, 1, "the dataset the work prepared");
    assert.match(data[0]!.dataset, /^data-[0-9a-f]{20}$/);
    assert.ok(Array.isArray(data[0]!.named_in_results));
    const facts = data[0] as unknown as { untradable?: { sessions: number; basis: string }; untradable_named?: boolean; suspended_named?: boolean };
    assert.ok("tradable" in data[0]!.attributes, "the canonical snapshot actually carries trading-state attributes");
    assert.equal(facts.untradable_named, false, "the actual result did not expose a read of individual trading-state dates");
    assert.equal(facts.suspended_named, undefined, "the projection must not imply suspension-cause proof");
    assert.match(loss, /untradable_named/, "the evaluator reads the corrected marker with the work");
    assert.match(loss, /named_in_results/, "the evaluator reads it with the work");
  } finally {
    await studio.close();
  }
});

test("a defect placed at a unit is that unit's agent, and a node the work does not have is asked for once more (D6 on r57, finding 150)", async () => {
  const asked: string[] = [];
  const AUDIT = "Coverage: no gaps; suspension cannot be established from the dataset.";
  let node = "u1";
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (isLoss(system)) {
      asked.push(text);
      return recordLoss({ defects: [{ component: "hard", severity: "major", node: asked.length === 1 ? node : "agent-auditor", layer: "member", what: "The coverage audit left out suspended days.", quote: AUDIT }], evidence: "model", reasons: "The audit missed suspensions.", focus: "", usage: [] });
    }
    if (system.includes("Check coverage and survivorship")) return say(AUDIT);
    if (last.role === "user" && text.startsWith("Audit the data")) return call("work_start", { title: "Audit", objective: "Audit the SSE 50 data's coverage.", agent: "agent-auditor" });
    if (last.role === "toolResult" && text.includes("Started u1")) return say("Started the audit.");
    if (last.role === "user" && text.includes("[Work unit u1")) return say("The data is complete.");
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "curator-unit-node");
  try {
    const asset = { kind: "agent", name: "Coverage Auditor", scope: "Check market data", content: { role: { owns: ["Check data coverage and survivorship"], notOwns: ["Comparing signals"] }, instructions: "Check coverage and survivorship of the data a study will use, and say what is missing.", capabilities: ["research"], card: { summary: "Checks data coverage", tags: ["data"] }, samples: ["Check SSE 50 coverage", "Find survivorship gaps"] } };
    const proposed = await proposeBuild(studio.engine, { build_id: "build-auditor-unit", asset_id: "agent-auditor", asset, record: { fixture: true }, rationale: "A report to check with", parent_version: null });
    await studio.engine.decideProposal(proposed.proposal_id, await studio.engine.reviewProposal(proposed.proposal_id, { reviewer: "test", passed: true, findings: [{ checked: "fixture" }] }), true);
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Audit the data before the study");
    for (let tries = 0; tries < 400 && (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units.u1?.status !== "done"; tries++) await delay(50);
    await studio.harness.waitForIdle(BG);
    const root = (await studio.harness.snapshot(TurnDoc, conversationId(id)!, BG))!.root!;
    const unit = await studio.curator.judge(conversationId(id)!, id, root, "Audit the data", "check");
    assert.ok(!("failed" in unit.asked) && mainDefect(unit.asked.defects).node === "agent-auditor", "u1 is the agent that did the audit");
    assert.equal(asked.length, 1, "no second reading for a unit's name");
    asked.length = 0;
    node = "agent-ghost";
    const ghost = await studio.curator.judge(conversationId(id)!, id, root, "Audit the data", "check");
    assert.equal(asked.length, 2, "asked once more for an agent the work does not have");
    assert.match(asked[1]!, /agent-ghost is not one\. The agents here are [^\n]*agent-auditor/);
    assert.ok(!("failed" in ghost.asked) && mainDefect(ghost.asked.defects).node === "agent-auditor");
  } finally {
    await studio.close();
  }
});

test("a general unit mapped back to its starter is member work, even when the evaluator calls it a group line (172)", async () => {
  const AUDIT = "Coverage is complete; suspended days were not checked.";
  const models = scriptedModels(({ messages, last, text }) => {
    if (isLoss(systemText(messages))) return recordLoss({ defects: [{ component: "hard", severity: "major", node: "research-assistant>u1", layer: "group", what: "The assistant's audit missed suspended days.", quote: AUDIT }], evidence: "model", reasons: "Suspensions were not checked.", focus: "", usage: [] });
    if (systemText(messages).includes("You complete one piece of work handed to you by another agent")) return say(AUDIT);
    if (last.role === "user" && text.startsWith("Audit the data")) return call("work_start", { title: "Audit coverage", objective: "Check the data's coverage and suspended days." });
    return say("Audit received.");
  });
  const studio = await openStudio(fixture, models, "curator-self-line");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Audit the data before comparing signals");
    for (let tries = 0; tries < 400 && (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units.u1?.status !== "done"; tries++) await delay(50);
    assert.equal((await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units.u1?.status, "done");
    await studio.harness.waitForIdle(BG);
    const root = (await studio.harness.snapshot(TurnDoc, conversationId(id)!, BG))!.root!;
    const judged = await studio.curator.judge(conversationId(id)!, id, root, "Audit coverage", "check");
    assert.ok(!("failed" in judged.asked));
    const defect = mainDefect(judged.asked.defects);
    assert.deepEqual([defect.node, defect.layer], ["research-assistant", "member"]);
    assert.equal(judged.quoted, true);
  } finally {
    await studio.close();
  }
});

test("a defect placed at the coordinator of the agent that took its quoted step is asked once more (D6 on r53)", async () => {
  const asked: string[] = [];
  const AUDIT = "Coverage: no gaps; suspension cannot be established from the dataset.";
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (isLoss(system)) {
      asked.push(text);
      // The first reading places the audit's defect at the coordinator; told who took the step, it moves it.
      const node = asked.length === 1 ? "research-assistant" : "agent-checker";
      return recordLoss({ defects: [{ component: "hard", severity: "major", node, layer: "member", what: "The coverage audit left out suspended days.", quote: AUDIT }], evidence: "model", reasons: "The audit missed suspensions.", focus: "", usage: [] });
    }
    if (system.includes("Check coverage and survivorship")) return say(AUDIT);
    if (last.role === "user" && text.startsWith("Audit the data")) return call("work_start", { title: "Audit", objective: "Audit the SSE 50 data's coverage.", agent: "agent-checker" });
    if (last.role === "toolResult" && text.includes("Started u1")) return say("Started the audit.");
    if (last.role === "user" && text.includes("[Work unit u1")) return say("The data is complete.");
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "curator-placed");
  try {
    const asset = { kind: "agent", name: "Data Checker", scope: "Check market data", content: { role: { owns: ["Check data coverage and survivorship"], notOwns: ["Comparing signals"] }, instructions: "Check coverage and survivorship of the data a study will use, and say what is missing.", capabilities: ["research"], card: { summary: "Checks data coverage", tags: ["data"] }, samples: ["Check SSE 50 coverage", "Find survivorship gaps"] } };
    const proposed = await proposeBuild(studio.engine, { build_id: "build-checker-placed", asset_id: "agent-checker", asset, record: { fixture: true }, rationale: "A report to check with", parent_version: null });
    await studio.engine.decideProposal(proposed.proposal_id, await studio.engine.reviewProposal(proposed.proposal_id, { reviewer: "test", passed: true, findings: [{ checked: "fixture" }] }), true);
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Audit the data before the study");
    for (let tries = 0; tries < 400 && (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units.u1?.status !== "done"; tries++) await delay(50);
    await studio.harness.waitForIdle(BG);
    const root = (await studio.harness.snapshot(TurnDoc, conversationId(id)!, BG))!.root;
    const judged = await studio.curator.judge(conversationId(id)!, id, root!, "Audit the data", "check");
    assert.equal(asked.length, 2, "asked once more");
    assert.match(asked[1]!, /The quoted step of the main defect was taken by agent-checker, not research-assistant\. Place the defect at the agent that took the step/);
    assert.ok(!("failed" in judged.asked) && mainDefect(judged.asked.defects).node === "agent-checker" && judged.quoted, "the second reading stands, with its quote");
  } finally {
    await studio.close();
  }
});

test("the defect feedback names, quoted from the redo the feedback started, is asked once more against the original (D6 on r67, finding 161)", async () => {
  const record = { node: "research-assistant", process: "The data is complete. [Work unit u2] That is 36 monthly samples", plans: [{ root: "r1", steps: [{ title: "Check monthly samples of members", doer: "agent-checker" }] }], units: [{ root: "r1", agent: { id: "agent-checker" }, answer: "Coverage looks fine." }, { root: "r2", agent: { id: "agent-checker" }, brief: { objective: "Check monthly samples of members" }, answer: "That is 36 monthly samples: 2022-01-31, 2022-02-28." }] } as unknown as JsonObject;
  assert.equal(inRedo(record, "That is 36 monthly samples", "r2"), true, "in a unit the feedback request started, though relayed to the conversation");
  assert.equal(inRedo(record, "Coverage looks fine.", "r2"), false, "in the original's unit");
  assert.equal(inRedo(record, "The data is complete.", "r2"), false, "the conversation's own words");
  assert.equal(inRedo(record, "Check monthly samples of members", "r2"), false, "the original's plan step, handed on again in the redo");

  const asked: string[] = [];
  const AUDIT = "Suspended on 2024-03-01 and 2024-03-04; members as of each month end listed.";
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (isFeedbackCheck(system)) return call("record_feedback", { feedback: text.includes("wrong") ? "correction" : "none" });
    if (isLoss(system)) {
      if (text.includes("Nobody gave feedback")) return recordLoss({ defects: [], evidence: "model", reasons: "Fine.", focus: "", usage: [] });
      asked.push(text);
      // The first reading quotes the redo's audit as the defect named; told so, it quotes the original.
      const quote = asked.length === 1 ? AUDIT : "The data is complete.";
      const node = asked.length === 1 ? "agent-redo-auditor" : "research-assistant";
      // Read as behavior, though the user said it: the platform knows spoken feedback for a fact (finding 164).
      return recordLoss({ defects: [{ component: "hard", severity: "major", node, layer: "member", raised: true, what: "The audit left out suspended days.", quote }], evidence: "behavior", redo: "fixed", task_specific: false, reasons: "Suspensions were missing.", focus: "", usage: [] });
    }
    if (system.includes("Audit suspensions and month-end members")) return say(AUDIT);
    if (last.role === "user" && text.startsWith("Audit the data")) return say("The data is complete.");
    if (last.role === "user" && text.includes("wrong")) return call("work_start", { title: "Audit again", objective: "List the suspended days and month-end members of the SSE 50 data.", agent: "agent-redo-auditor" });
    if (last.role === "toolResult" && text.includes("Started u1")) return say("Started the audit again.");
    if (last.role === "user" && text.includes("[Work unit u1")) return say("Redone: the suspensions are listed.");
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "curator-redo");
  try {
    const asset = { kind: "agent", name: "Redo Auditor", scope: "Audit market data again", content: { role: { owns: ["Check data coverage and survivorship"], notOwns: ["Comparing signals"] }, instructions: "Audit suspensions and month-end members of the data a study will use, and say what is missing.", capabilities: ["research"], card: { summary: "Checks data coverage", tags: ["data"] }, samples: ["Check SSE 50 coverage", "Find survivorship gaps"] } };
    const proposed = await proposeBuild(studio.engine, { build_id: "build-redo-auditor", asset_id: "agent-redo-auditor", asset, record: { fixture: true }, rationale: "A report to check with", parent_version: null });
    await studio.engine.decideProposal(proposed.proposal_id, await studio.engine.reviewProposal(proposed.proposal_id, { reviewer: "test", passed: true, findings: [{ checked: "fixture" }] }), true);
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Audit the data before the study");
    await studio.harness.waitForIdle(BG);
    for (let round = 0; round < 3 && (await studio.curator.checkOnce()); round++);
    await studio.conversations.send(id, "That is wrong: the suspended days are missing, redo it");
    for (let tries = 0; tries < 400 && (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units.u1?.status !== "done"; tries++) await delay(50);
    await studio.harness.waitForIdle(BG);
    for (let round = 0; round < 3 && (await studio.curator.checkOnce()); round++);
    assert.equal(asked.length, 2, "asked once more");
    assert.match(asked[1]!, /Your quote of the defect the feedback names is from the redo, work started after the feedback: "Suspended on 2024-03-01[\s\S]*That defect is in the original \("Audit the data before the study"\)/);
    const signal = Object.values((await studio.harness.snapshot(CuratorDoc, BG))!.signals ?? {}).find((item) => item.quote);
    assert.deepEqual([signal?.node, signal?.quote], ["research-assistant", "The data is complete."], "the second reading stands, quoting the original");
    assert.equal(signal?.evidence, "answer", "the defect the user's words name rests on their words");
    // The capture keeps the work as it stood when the original ended, for a replay's downstream synthesis (finding 165).
    const kept = (await studio.engine.experience(signal!.capture!)).transcript as { original_work?: { process: string; units: unknown[] } };
    assert.equal(kept.original_work?.process, "USER: Audit the data before the study", "the original's own work, before the feedback and the redo");
    assert.deepEqual(kept.original_work!.units, [], "no unit had been started by then");
  } finally {
    await studio.close();
  }
});

test("a unit the feedback sends back stays the original's: its audit is not the redo's, and the original's work keeps it (S1 on r76, finding 166)", async () => {
  const asked: string[] = [];
  const FIRST = "Coverage: complete, no gaps in the SSE 50 data.";
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (isFeedbackCheck(system)) return call("record_feedback", { feedback: text.includes("wrong") ? "correction" : "none" });
    if (isLoss(system)) {
      if (text.includes("Nobody gave feedback")) return recordLoss({ defects: [], evidence: "model", reasons: "Fine.", focus: "", usage: [] });
      asked.push(text);
      return recordLoss({ defects: [{ component: "hard", severity: "major", node: "agent-sendback-auditor", layer: "member", raised: true, what: "The audit left out suspended days.", quote: FIRST }], evidence: "answer", redo: "fixed", task_specific: false, reasons: "Suspensions were missing.", focus: "", usage: [] });
    }
    if (system.includes("Audit sent-back coverage")) return say(last.role === "user" && text.includes("List the suspended days") ? "Suspended on 2024-03-01 and 2024-03-04." : FIRST);
    if (last.role === "user" && text.startsWith("Audit the data")) return call("work_start", { title: "Audit", objective: "Audit the SSE 50 data's coverage.", agent: "agent-sendback-auditor" });
    if (last.role === "toolResult" && text.includes("Started u1")) return say("Started the audit.");
    if (last.role === "user" && text.includes("wrong")) return call("work_send", { unit: "u1", message: "List the suspended days.", budget: { tool_calls: 10 } });
    if (last.role === "toolResult" && last.toolName === "work_send") return say("Sent the audit back.");
    if (last.role === "user" && text.includes("[Work unit u1")) return say(text.includes("Suspended on") ? "Redone: the suspended days are listed." : "The data is complete.");
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "curator-sentback");
  try {
    const asset = { kind: "agent", name: "Sendback Auditor", scope: "Audit market data", content: { role: { owns: ["Audit data coverage"], notOwns: ["Comparing signals"] }, instructions: "Audit sent-back coverage of the data a study will use, and say what is missing.", capabilities: ["research"], card: { summary: "Audits data coverage", tags: ["data"] }, samples: ["Audit SSE 50 coverage", "Find coverage gaps"] } };
    const proposed = await proposeBuild(studio.engine, { build_id: "build-sendback-auditor", asset_id: "agent-sendback-auditor", asset, record: { fixture: true }, rationale: "A report to check with", parent_version: null });
    await studio.engine.decideProposal(proposed.proposal_id, await studio.engine.reviewProposal(proposed.proposal_id, { reviewer: "test", passed: true, findings: [{ checked: "fixture" }] }), true);
    const { id } = await studio.conversations.create();
    const done = async (reports: number) => {
      for (let tries = 0; tries < 400 && ((await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units.u1?.reported?.length ?? 0) < reports; tries++) await delay(50);
      await studio.harness.waitForIdle(BG);
    };
    await studio.conversations.send(id, "Audit the data before the study");
    await done(1);
    for (let round = 0; round < 3 && (await studio.curator.checkOnce()); round++);
    await studio.conversations.send(id, "That is wrong: the suspended days are missing, redo it");
    await done(2);
    for (let round = 0; round < 3 && (await studio.curator.checkOnce()); round++);
    assert.equal(asked.length, 1, "the original's audit, quoted, is not asked about as the redo's");
    const state = (await studio.harness.snapshot(CuratorDoc, BG))!;
    const signal = Object.values(state.signals ?? {}).find((item) => item.quote);
    const kept = (await studio.engine.experience(signal!.capture!)).transcript as { units: { unit: string; root: string; sent_back_in?: string }[]; original_work?: { process: string; units: { unit: string }[] } };
    const roots = (await (await studio.harness.conversation(conversationId(id)!, BG))!.entries({ order: "ascending" }, 200, undefined, BG)).items.filter((entry) => entry.kind === "raqs.user").map((entry) => String((entry.data as { root: string }).root));
    assert.deepEqual([kept.units[0]!.unit, kept.units[0]!.root, kept.units[0]!.sent_back_in], ["u1", roots[0], roots[1]], "started for the original, sent back by the feedback");
    assert.deepEqual(kept.original_work!.units.map((unit) => unit.unit), ["u1"], "the original's work keeps the unit it started");
    assert.ok(kept.original_work!.process.startsWith("USER: Audit the data before the study") && !kept.original_work!.process.includes("redo it"), "the original turn's own process");
  } finally {
    await studio.close();
  }
});

test("feedback on an earlier request than the one just before it is judged against that request (finding 157)", async () => {
  const checks: string[] = [];
  const losses: string[] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (isFeedbackCheck(system)) {
      checks.push(text);
      // The handoff of the first request is what the message points at.
      return call("record_feedback", text.includes("handed out") ? { feedback: "correction", about: 2 } : { feedback: "none" });
    }
    if (isLoss(system)) {
      losses.push(text);
      return recordLoss({ defects: [], evidence: "answer", redo: "fixed", task_specific: false, reasons: "Fine.", focus: "", usage: [] });
    }
    if (last.role === "user" && text.startsWith("Check the data")) return say("Checked the coverage on the final date.");
    if (last.role === "user" && text.startsWith("Now compare")) return say("Compared momentum and reversal.");
    if (last.role === "user") return say("Redone: the check now covers each month's members.");
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "curator-earlier");
  try {
    const { id } = await studio.conversations.create();
    for (const text of ["Check the data coverage first", "Now compare momentum and reversal", "When the check was handed out, nobody asked for point-in-time members"]) {
      await studio.conversations.send(id, text);
      await studio.harness.waitForIdle(BG);
      for (let round = 0; round < 3 && (await studio.curator.checkOnce()); round++);
    }
    const asked = checks.at(-1)!;
    assert.match(asked, /Request 1 \(just before the message\): Now compare momentum and reversal[\s\S]*Request 2: Check the data coverage first/, "the check reads the requests before, the one just before first");
    assert.match(losses.at(-1)!, /on an earlier request than the one just before it, which asked: "Check the data coverage first"/, "the original is the request the feedback is about");
  } finally {
    await studio.close();
  }
});

test("the feedback check's reach counts requests that did work, so control turns between leave the original in reach (finding 157 on r66)", async () => {
  const checks: string[] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (isFeedbackCheck(system)) {
      checks.push(text);
      return call("record_feedback", text.includes("handed out") ? { feedback: "correction", about: 4 } : { feedback: "none" });
    }
    if (isLoss(system)) return recordLoss({ defects: [], evidence: "answer", redo: "fixed", task_specific: false, reasons: "Fine.", focus: "", usage: [] });
    if (last.role === "user" && text.startsWith("Status")) return call("work_status", {});
    if (last.role === "toolResult") return say("Nothing is running.");
    if (last.role === "user") return say(`Done: ${text.slice(0, 30)}.`);
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "curator-reach");
  try {
    const { id } = await studio.conversations.create();
    const said = ["Check the data coverage first", "Status?", "Status again?", "Now compare momentum and reversal", "Then rank the two by IC", "And add a size control", "When the check was handed out, nobody asked for point-in-time members"];
    for (const text of said) {
      await studio.conversations.send(id, text);
      await studio.harness.waitForIdle(BG);
      await waitForTurnEnd(studio, id);
      for (let round = 0; round < 3 && (await studio.curator.checkOnce()); round++);
    }
    const asked = checks.at(-1)!;
    assert.match(asked, /Request 1 \(just before the message\): And add a size control[\s\S]*Request 3: Now compare[\s\S]*Request 4: Check the data coverage first/, "the two status requests are not counted in the reach");
    assert.doesNotMatch(asked, /Status/, "a request that only looked at work is left out");
    // The public path the diagnosis measurement uses reads the same requests and names the original.
    const turns = await studio.harness.conversation(conversationId(id)!, BG).then((conversation) => conversation!.entries({ order: "ascending" }, 100, undefined, BG));
    const root = String((turns.items.filter((entry) => entry.kind === "raqs.user").at(-1)!.data as { root: string }).root);
    const read = await studio.curator.feedbackFor(conversationId(id)!, root, "Reach");
    assert.equal(read?.kind, "correction");
    assert.equal(read?.about?.text, "Check the data coverage first");
    assert.equal(read?.about?.earlier, true);
  } finally {
    await studio.close();
  }
});

test("requests pool by the mechanism the evaluator names, with its decisive step found in the work; its study accounts for each defect", async () => {
  // Platform design §44, after RSI RSI v5.2: a mechanism is the unit of evidence, not the agent and the component.
  const asked: string[] = [];
  const refusals: string[] = [];
  let brief = "";
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (isFeedbackCheck(system)) return call("record_feedback", { feedback: text.includes("wrong") ? "correction" : "none" });
    if (isLoss(system)) {
      // The periodic check finds the first requests fine; the feedback finds the mechanism.
      if (text.includes("Nobody gave feedback")) return recordLoss({ defects: [], evidence: "model", went_well: true, reasons: "The draft was what was asked.", focus: "", usage: [] });
      asked.push(text);
      const open = /- (m-[0-9a-f]{10}) \(/.exec(text)?.[1];
      // The first evaluation paraphrases instead of quoting; asked again, it quotes the work.
      const quote = asked.length === 1 ? "The agent ignored what the user had said about costs." : "Drafted a momentum study at 7 bps per side.";
      return recordLoss({ defects: [{ component: "hard", severity: "major", node: "research-assistant", what: "The draft used costs the user had corrected.", mechanism: "asked to draft a study, it priced trades at costs the user had corrected before", quote, ...(open ? { ledger: open } : {}) }], evidence: "answer", redo: "fixed", task_specific: false, reasons: "The user corrected the costs.", focus: "Learn to keep the user's cost corrections.", usage: [] });
    }
    if (system.includes("You run one learning study")) {
      const feedback = /art-[0-9a-f]{24}/.exec(system)?.[0];
      const unresolved = { hypothesis: "The drafts kept default costs after the user corrected them.", owner: "execution", asset_ids: [], status: "unresolved", intervention: "none", support_refs: [feedback!], next_check: "Watch the next drafts." };
      if (last.role === "user") {
        brief = `${system}\n${text}`;
        return call("learning_diagnose", { findings: [unresolved] });
      }
      if (last.role === "toolResult" && last.toolName === "learning_diagnose" && last.isError) {
        refusals.push(text);
        return call("learning_diagnose", { findings: [unresolved], unexplained: listed(system) });
      }
      if (last.role === "toolResult" && last.toolName === "learning_diagnose") {
        return call("study_finish", { summary: "Nothing to propose yet.", evidence: [json(last).artifact_id], report: { verdict: "The three drafts share the mechanism, but no asset holds the corrected costs yet.", findings: ["The user corrected the costs three times."], limitations: [], next_steps: [] } });
      }
      return say("Done.");
    }
    if (last.role === "user" && text.includes("wrong")) return say("Redone with stamp duty.");
    if (last.role === "user") return say("Drafted a momentum study at 7 bps per side.");
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "curator-ledger");
  try {
    for (let request = 0; request < 3; request++) {
      const { id } = await studio.conversations.create();
      await studio.conversations.send(id, "Draft a momentum study");
      await studio.harness.waitForIdle(BG);
      await studio.curator.checkOnce();
      await studio.conversations.send(id, "That is wrong: the costs include stamp duty on sells, redo it");
      await studio.harness.waitForIdle(BG);
      for (let round = 0; round < 3 && (await studio.curator.checkOnce()); round++);
    }
    let state = (await studio.harness.snapshot(CuratorDoc, BG))!;
    // The paraphrase was not in the work, so the evaluator was asked once more and quoted it.
    assert.match(asked[1]!, /Your quote of the main defect's decisive step is not in the work: "The agent ignored/);
    const mechanisms = Object.values(state.mechanisms ?? {});
    assert.equal(mechanisms.length, 1, "the three requests are one mechanism");
    const [mechanism] = mechanisms;
    assert.match(mechanism!.statement, /priced trades at costs the user had corrected/);
    assert.ok(asked.slice(2).every((text) => text.includes(`- ${mechanism!.id} (research-assistant, hard)`)), "later evaluations see the open mechanism");
    const signals = Object.values(state.signals ?? {});
    assert.ok(signals.length === 3 && signals.every((signal) => signal.mechanism === mechanism!.id && signal.quote === "Drafted a momentum study at 7 bps per side."));
    // Each corrected request is an improvement case at its defect's step, replacing the work-done-well case the daily
    // check had first kept it as (§301); the redo fixed it, so it is one the user corrected.
    for (const signal of signals) {
      const kept = state.samples?.[signal.root];
      assert.deepEqual([kept?.source, kept?.replayable, kept?.defect], ["fixed_after_feedback", ["research-assistant"], { what: "The draft used costs the user had corrected.", node: "research-assistant", component: "hard", quote: "Drafted a momentum study at 7 bps per side.", mechanism: mechanism!.id, evaluator: signal.evaluator }]);
    }
    // One study for the mechanism: it names the mechanism and each decisive step, and accounts for each defect.
    const study = Object.keys(state.legs ?? {})[0]!;
    assert.equal(state.legs![study]!.group, `m:${mechanism!.id}`);
    for (let tries = 0; tries < 400 && !(state.legs![study]!.settled); tries++) {
      await delay(50);
      await studio.curator.checkOnce();
      state = (await studio.harness.snapshot(CuratorDoc, BG))!;
    }
    // The brief carries the request as JSON, so its quotation marks are escaped.
    assert.match(brief, /Learn the mechanism \\?"asked to draft a study, it priced trades at costs the user had corrected before\\?"/);
    assert.match(brief, /Its decisive step, quoted from the work: \\?"Drafted a momentum study at 7 bps per side\.\\?"/);
    // It reads two of the three and holds one out for its candidates' acceptance: two defects to account for.
    assert.deepEqual(listed(brief), ["d1", "d2"]);
    assert.ok(state.legs![study]!.held && !brief.includes(state.legs![study]!.held!), "the held-out request is not in the brief");
    assert.match(refusals[0] ?? "", /Account for d1, d2/);
    assert.equal(state.legs![study]!.outcome, "empty");
    // What the study read and held out is search material from now on: it accepts no later change (D_search, §301).
    assert.deepEqual(signals.map((signal) => state.samples![signal.root]!.seen?.by).sort(), [study, study, study]);
    const after = state.mechanisms![mechanism!.id]!;
    assert.deepEqual([after.state, after.attempts.map((attempt) => [attempt.study, attempt.outcome])], ["resting", [[study, "empty"]]]);
    assert.match(after.attempts[0]!.reason ?? "", /no asset holds the corrected costs yet/);

    // At rest it is still shown to the evaluator, so a request that shows it again is pooled under the same mechanism:
    // new evidence, which can open it again once enough of it gathers (§44.3).
    const seen = asked.length;
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Draft a momentum study");
    await studio.harness.waitForIdle(BG);
    await studio.curator.checkOnce();
    await studio.conversations.send(id, "That is wrong: the costs include stamp duty on sells, redo it");
    await studio.harness.waitForIdle(BG);
    for (let round = 0; round < 3 && (await studio.curator.checkOnce()); round++);
    state = (await studio.harness.snapshot(CuratorDoc, BG))!;
    assert.ok(asked.slice(seen).some((text) => text.includes(`- ${mechanism!.id} (research-assistant, hard)`)), "the resting mechanism is listed with its attempts");
    const fresh = Object.values(state.signals ?? {}).filter((signal) => !signal.leg);
    assert.ok(fresh.length === 1 && fresh[0]!.mechanism === mechanism!.id && fresh[0]!.at > after.attempts[0]!.at, "the new request is new evidence for the same mechanism");
    assert.equal(Object.keys(state.legs ?? {}).length, 1, "one request alone does not open it again");
    assert.equal(state.samples![fresh[0]!.root]!.seen, undefined, "a request no study read is a case a change can be accepted on");
  } finally {
    await studio.close();
  }
});

test("a learning study that stops short fails, since nobody resumes one, and leaves no mechanism held by it (row 2, unit u11)", async () => {
  const models = scriptedModels(({ messages, text, last }) => {
    const system = systemText(messages);
    if (isFeedbackCheck(system)) return call("record_feedback", { feedback: text.includes("wrong") ? "correction" : "none" });
    if (isLoss(system)) {
      if (text.includes("Nobody gave feedback")) return recordLoss({ defects: [], evidence: "model", went_well: true, reasons: "The draft was what was asked.", focus: "", usage: [] });
      return recordLoss({ defects: [{ component: "hard", severity: "major", node: "research-assistant", what: "The draft used costs the user had corrected.", mechanism: "asked to draft a study, it priced trades at costs the user had corrected before", quote: "Drafted a momentum study at 7 bps per side." }], evidence: "answer", redo: "fixed", task_specific: false, reasons: "The user corrected the costs.", focus: "Learn to keep the user's cost corrections.", usage: [] });
    }
    if (system.includes("You run one learning study")) return say("I cannot finish this study: the diagnosis keeps being refused.");
    if (last.role === "user" && text.includes("wrong")) return say("Redone with stamp duty.");
    if (last.role === "user") return say("Drafted a momentum study at 7 bps per side.");
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "curator-stopped-short");
  try {
    for (let request = 0; request < 3; request++) {
      const { id } = await studio.conversations.create();
      await studio.conversations.send(id, "Draft a momentum study");
      await studio.harness.waitForIdle(BG);
      await studio.curator.checkOnce();
      await studio.conversations.send(id, "That is wrong: the costs include stamp duty on sells, redo it");
      await studio.harness.waitForIdle(BG);
      for (let round = 0; round < 3 && (await studio.curator.checkOnce()); round++);
    }
    let state = (await studio.harness.snapshot(CuratorDoc, BG))!;
    const study = Object.keys(state.legs ?? {})[0]!;
    for (let tries = 0; tries < 400 && !state.legs![study]!.settled; tries++) {
      await delay(50);
      await studio.curator.checkOnce();
      state = (await studio.harness.snapshot(CuratorDoc, BG))!;
    }
    assert.equal(state.legs![study]!.outcome, "failed");
    assert.equal((await studio.engine.study(study)).state, "failed", "it does not stay paused for a reader who never comes");
    const unit = Object.values((await studio.harness.snapshot(WorkDoc, conversationId(state.desk!)!, BG))!.units).find((item) => item.studyId === study)!;
    assert.equal(unit.status, "blocked", "the work keeps what really happened to it");
  } finally {
    await studio.close();
  }
});

test("a study that stopped short is settled once; the owner's requirement rests before a new study, never the same one again (§211.3)", async () => {
  let studies = 0;
  const models = scriptedModels(({ messages, text, last }) => {
    const system = systemText(messages);
    if (isFeedbackCheck(system)) return call("record_feedback", { feedback: text.includes("From now on") ? "requirement" : "none" });
    if (isLoss(system)) return recordLoss({ defects: [{ component: "align", severity: "major", node: "research-assistant", what: "The draft priced trades without stamp duty.", mechanism: "asked to draft a study, it left stamp duty out of the costs", quote: "Drafted a momentum study at 7 bps per side." }], evidence: "answer", redo: "fixed", standing: true, task_specific: false, reasons: "The user set a lasting requirement.", focus: "Learn to include stamp duty.", usage: [] });
    if (system.includes("You run one learning study")) return last.role === "user" ? (studies++, say("I cannot finish this study: the diagnosis keeps being refused.")) : say("Stopped.");
    if (last.role === "user" && text.includes("From now on")) return say("Redone with stamp duty.");
    if (last.role === "user") return say("Drafted a momentum study at 7 bps per side.");
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "curator-relearn");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Draft a momentum study");
    await studio.harness.waitForIdle(BG);
    await studio.curator.checkOnce();
    await studio.conversations.send(id, "From now on every study charges stamp duty on sells; redo it");
    await studio.harness.waitForIdle(BG);
    let state = (await studio.harness.snapshot(CuratorDoc, BG))!;
    for (let tries = 0; tries < 400 && !Object.values(state.legs ?? {}).some((leg) => leg.settled); tries++) {
      await studio.curator.checkOnce();
      await studio.harness.waitForIdle(BG);
      state = (await studio.harness.snapshot(CuratorDoc, BG))!;
    }
    const [first] = Object.keys(state.legs ?? {});
    assert.equal(state.legs![first!]!.outcome, "failed");
    // Further checks neither settle it again nor open it again: one attempt on record, one study run.
    for (let round = 0; round < 5; round++) await studio.curator.checkOnce();
    await studio.harness.waitForIdle(BG);
    state = (await studio.harness.snapshot(CuratorDoc, BG))!;
    const mechanism = Object.values(state.mechanisms ?? {}).find((item) => item.attempts.length)!;
    assert.deepEqual(mechanism.attempts.map((attempt) => [attempt.study, attempt.outcome]), [[first, "failed"]], "settled once");
    assert.deepEqual(Object.keys(state.legs ?? {}), [first], "the owner's requirement waits out the rest after a failed study");
    assert.equal(state.cooling![`m:${mechanism.id}`]!.streak, 1);
    assert.equal(state.started, 1, "the day's learning allowance is not spent on a study that stopped");
    // Once the rest has passed, learning from the same work opens a new study.
    await studio.harness.commit(async (tx) => { (await tx.doc(CuratorDoc)).cooling![`m:${mechanism.id}`]!.until = 0; }, BG);
    for (let round = 0; round < 3 && Object.keys(state.legs ?? {}).length < 2; round++) {
      await studio.curator.checkOnce();
      state = (await studio.harness.snapshot(CuratorDoc, BG))!;
    }
    const legs = Object.keys(state.legs ?? {});
    assert.equal(legs.length, 2, JSON.stringify(state.legs));
    assert.notEqual(legs[1], first, "a new study, not the one that stopped");
    await studio.harness.waitForIdle(BG);
    const units = Object.values((await studio.harness.snapshot(WorkDoc, conversationId(state.desk!)!, BG))!.units);
    assert.deepEqual(units.map((unit) => unit.studyId), legs, "each study its own unit on the desk");
    assert.ok(studies >= 2 && (await studio.engine.study(legs[1]!)).state !== "failed", "the new study runs");
  } finally {
    await studio.close();
  }
});

test("a study that places its mechanism's cause at another agent or line keeps it there: the studied mechanism goes into one at that node (finding 158)", async () => {
  let brief = "";
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (isFeedbackCheck(system)) return call("record_feedback", { feedback: text.includes("wrong") ? "correction" : "none" });
    if (isLoss(system)) {
      if (text.includes("Nobody gave feedback")) return recordLoss({ defects: [], evidence: "model", went_well: true, reasons: "The draft was what was asked.", focus: "", usage: [] });
      const open = /- (m-[0-9a-f]{10}) \(/.exec(text)?.[1];
      return recordLoss({ defects: [{ component: "hard", severity: "major", node: "research-assistant", what: "The draft used costs the user had corrected.", mechanism: "asked to draft a study, it priced trades at costs the user had corrected before", quote: "Drafted a momentum study at 7 bps per side.", ...(open ? { ledger: open } : {}) }], evidence: "answer", redo: "fixed", task_specific: false, reasons: "The user corrected the costs.", focus: "Learn to keep the user's cost corrections.", usage: [] });
    }
    if (system.includes("You run one learning study")) {
      const feedback = /art-[0-9a-f]{24}/.exec(system)?.[0];
      if (last.role === "user") {
        brief = `${system}\n${text}`;
        // Walking back, the drafting was right for what it was handed: the brief it was handed dropped the costs.
        return call("learning_diagnose", { findings: [{ hypothesis: "Handing the draft on, the coordinator's brief left out the costs the user had corrected.", owner: "execution", asset_ids: [], status: "supported", intervention: "none", support_refs: [feedback!], next_check: "Read the next briefs.", stage: "handoff", layer: "group", node: "research-assistant>agent-planner", component: "proc", explains: listed(system) }] });
      }
      if (last.role === "toolResult" && last.toolName === "learning_diagnose" && !last.isError) {
        return call("study_finish", { summary: "Nothing to propose yet.", evidence: [json(last).artifact_id], report: { verdict: "The cause is the brief, not the drafting.", findings: ["The brief dropped the corrected costs."], limitations: [], next_steps: [] } });
      }
      return say("Done.");
    }
    if (last.role === "user" && text.includes("wrong")) return say("Redone with stamp duty.");
    if (last.role === "user") return say("Drafted a momentum study at 7 bps per side.");
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "curator-moved");
  try {
    for (let request = 0; request < 3; request++) {
      const { id } = await studio.conversations.create();
      await studio.conversations.send(id, "Draft a momentum study");
      await studio.harness.waitForIdle(BG);
      await studio.curator.checkOnce();
      await studio.conversations.send(id, "That is wrong: the costs include stamp duty on sells, redo it");
      await studio.harness.waitForIdle(BG);
      for (let round = 0; round < 3 && (await studio.curator.checkOnce()); round++);
    }
    let state = (await studio.harness.snapshot(CuratorDoc, BG))!;
    const [studied] = Object.values(state.mechanisms ?? {});
    const study = Object.keys(state.legs ?? {})[0]!;
    assert.equal(state.legs![study]!.group, `m:${studied!.id}`);
    for (let tries = 0; tries < 400 && !state.legs![study]!.settled; tries++) {
      await delay(50);
      await studio.curator.checkOnce();
      state = (await studio.harness.snapshot(CuratorDoc, BG))!;
    }
    assert.match(brief, /where the evidence places their cause at another agent or line, diagnose it there and propose there/, "the objective lets the study move the cause");
    assert.equal(state.legs![study]!.outcome, "empty");
    const before = state.mechanisms![studied!.id]!;
    const moved = state.mechanisms![before.merged_into ?? ""];
    assert.equal(before.state, "merged", "the studied mechanism is not left to rest where the cause is not");
    assert.deepEqual(before.attempts.map((attempt) => attempt.study), [study], "its attempt is kept");
    assert.ok(moved, "a mechanism at the node the study found");
    assert.deepEqual([moved!.node, moved!.component, moved!.state, moved!.merged_from], ["research-assistant>agent-planner", "proc", "resting", [studied!.id]]);
    assert.match(moved!.statement, /coordinator's brief left out the costs/);
    assert.deepEqual(moved!.attempts.map((attempt) => [attempt.study, attempt.outcome]), [[study, "empty"]], "studied once already, on this evidence");
    const read = Object.values(state.signals ?? {}).filter((signal) => signal.leg === study);
    assert.ok(read.length === 3 && read.every((signal) => signal.mechanism === moved!.id), "the work the study read and held out pools under it");
    assert.ok(state.cooling![`m:${moved!.id}`], "the rest is the new mechanism's");
  } finally {
    await studio.close();
  }
});

test("one decisive step placed at two layers is one defect: only another step counts for another mechanism (§215, RSI reader §7.11)", async () => {
  const STEP = "Drafted a momentum study at 7 bps per side.";
  const OTHER = "Reported the result without its window.";
  const models = scriptedModels(({ messages, text, last }) => {
    const system = systemText(messages);
    if (isFeedbackCheck(system)) return call("record_feedback", { feedback: text.includes("wrong") ? "correction" : "none" });
    if (isLoss(system)) {
      return recordLoss({
        defects: [
          { component: "hard", severity: "major", node: "research-assistant", what: "The draft priced trades without stamp duty.", mechanism: "asked to draft a study, it left stamp duty out of the costs", quote: STEP },
          { component: "proc", severity: "minor", node: "research-assistant>research-assistant-desk", what: "The brief did not carry the cost rules.", mechanism: "handing a draft on, the brief left out the desk's cost rules", quote: STEP },
          { component: "align", severity: "minor", node: "research-assistant", what: "The answer gave no window.", mechanism: "reporting a draft, it left out the window", quote: OTHER },
        ],
        evidence: "answer", redo: "fixed", task_specific: false, reasons: "The user corrected the costs.", focus: "Learn to include stamp duty.", usage: [],
      });
    }
    if (last.role === "user" && text.includes("wrong")) return say("Redone with stamp duty.");
    if (last.role === "user") return say(`${STEP} ${OTHER}`);
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "curator-one-step");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Draft a momentum study");
    await studio.harness.waitForIdle(BG);
    await studio.curator.checkOnce();
    await studio.conversations.send(id, "That is wrong: the costs include stamp duty on sells");
    await studio.harness.waitForIdle(BG);
    for (let round = 0; round < 3 && (await studio.curator.checkOnce()); round++);
    const signals = Object.values((await studio.harness.snapshot(CuratorDoc, BG))!.signals ?? {});
    const roots = [...new Set(signals.map((signal) => signal.root))];
    assert.ok(roots.length >= 1);
    for (const root of roots) {
      const its = signals.filter((signal) => signal.root === root);
      assert.deepEqual(its.map((signal) => [signal.quote, Boolean(signal.also)]).sort(), [[STEP, false], [OTHER, true]], "the step placed again at a line adds no signal; the other step counts for its own mechanism");
    }
    assert.ok(!signals.some((signal) => signal.node.includes(">")), "no signal at the line for the same step");
  } finally {
    await studio.close();
  }
});

test("a defect that is not a request's main one still counts for its mechanism: three requests led by other defects open its study (§44.1 A)", async () => {
  // The test session's G2b on r34: the same data-check gap in two pieces of work never pooled while another defect led
  // either. Each request here is led by a hard defect of its own, at an agent of its own, with no mechanism.
  const leads = ["research-assistant", "data-reader", "report-writer"];
  let judged = 0;
  let brief = "";
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (isFeedbackCheck(system)) return call("record_feedback", { feedback: text.includes("wrong") ? "correction" : "none" });
    if (isLoss(system)) {
      if (text.includes("Nobody gave feedback")) return recordLoss({ defects: [], evidence: "model", went_well: true, reasons: "Fine.", focus: "", usage: [] });
      const open = /- (m-[0-9a-f]{10}) \(/.exec(text)?.[1];
      // These agents are not in the scripted work, so the platform asks once more for a node it has (finding 150); the
      // second answer is the same, and the first stands.
      const lead = text.includes("is not one. The agents here are") ? leads[(judged - 1) % leads.length]! : leads[judged++ % leads.length]!;
      return recordLoss({
        defects: [
          { component: "hard", severity: "minor", node: lead, what: `A requirement ${lead} left out.` },
          { component: "proc", severity: "major", node: "research-assistant", what: "No one checked the data's coverage before the comparison.", mechanism: "asked for a comparison, it compared before any member checked the data's coverage", quote: "Compared the two signals directly.", ...(open ? { ledger: open } : {}) },
        ],
        evidence: "answer", redo: "fixed", task_specific: false, reasons: "The user pointed out the missing coverage check.", focus: "Learn to check coverage first.", usage: [],
      });
    }
    if (system.includes("You run one learning study")) {
      const feedback = /art-[0-9a-f]{24}/.exec(system)?.[0];
      const unresolved = { hypothesis: "Comparisons ran before a coverage check.", owner: "execution", asset_ids: [], status: "unresolved", intervention: "none", support_refs: [feedback!], next_check: "Watch the next comparisons." };
      if (last.role === "user") {
        brief = `${system}\n${text}`;
        return call("learning_diagnose", { findings: [unresolved] });
      }
      if (last.role === "toolResult" && last.toolName === "learning_diagnose" && last.isError) return call("learning_diagnose", { findings: [unresolved], unexplained: listed(system) });
      if (last.role === "toolResult" && last.toolName === "learning_diagnose") {
        return call("study_finish", { summary: "Nothing to propose yet.", evidence: [json(last).artifact_id], report: { verdict: "The comparisons share the mechanism; nothing to propose yet.", findings: ["Each compared before checking coverage."], limitations: [], next_steps: [] } });
      }
      return say("Done.");
    }
    if (last.role === "user" && text.includes("wrong")) return say("Redone with a coverage check.");
    if (last.role === "user") return say("Compared the two signals directly.");
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "curator-also");
  try {
    for (let request = 0; request < 3; request++) {
      const { id } = await studio.conversations.create();
      await studio.conversations.send(id, "Compare momentum with reversal");
      await studio.harness.waitForIdle(BG);
      await studio.curator.checkOnce();
      await studio.conversations.send(id, "That is wrong: nobody checked the data's coverage first, redo it");
      await studio.harness.waitForIdle(BG);
      for (let round = 0; round < 3 && (await studio.curator.checkOnce()); round++);
    }
    let state = (await studio.harness.snapshot(CuratorDoc, BG))!;
    const mechanisms = Object.values(state.mechanisms ?? {});
    assert.equal(mechanisms.length, 1, "the coverage gap is one mechanism, named again from the ledger");
    const mechanism = mechanisms[0]!;
    const entries = Object.entries(state.signals ?? {});
    const mains = entries.filter(([, signal]) => !signal.also);
    const also = entries.filter(([, signal]) => signal.also);
    assert.deepEqual(mains.map(([, signal]) => [signal.node, signal.component, signal.mechanism ?? null]).sort(), leads.map((lead) => [lead, "hard", null]).sort(), "each request's main defect pools where it did");
    assert.ok(also.length === 3 && also.every(([key, signal]) => key === `${signal.root}#${mechanism.id}` && signal.mechanism === mechanism.id && signal.component === "proc" && signal.severity === "major" && !signal.redo), "each request's other defect counts for its mechanism, without the request's flags");
    const [study, leg] = Object.entries(state.legs ?? {}).find(([, item]) => item.group === `m:${mechanism.id}`) ?? [];
    assert.ok(study && leg, "three requests that show it open its study");
    assert.ok(also.filter(([, signal]) => signal.leg === study).length >= 2 && mains.every(([, signal]) => !signal.leg), "the study's own signals are marked as read, not the requests' main ones");
    for (let tries = 0; tries < 400 && !state.legs![study]!.settled; tries++) {
      await delay(50);
      await studio.curator.checkOnce();
      state = (await studio.harness.snapshot(CuratorDoc, BG))!;
    }
    assert.match(brief, /Learn the mechanism \\?"asked for a comparison, it compared before any member checked the data's coverage\\?"/);
    assert.equal(state.legs![study]!.outcome, "empty");
  } finally {
    await studio.close();
  }
});

test("mechanisms too rare to learn alone are learned together in one joint study a day, and each is settled by itself", async () => {
  // Platform design §44.5, after RSI RSI v5.3: two mechanisms of the Research Assistant, one request each.
  let brief = "";
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (isFeedbackCheck(system)) return call("record_feedback", { feedback: text.includes("wrong") ? "correction" : "none" });
    if (isLoss(system)) {
      if (text.includes("Nobody gave feedback")) return recordLoss({ defects: [], evidence: "model", went_well: true, reasons: "Fine.", focus: "", usage: [] });
      const costs = text.includes("momentum");
      const defect = costs
        ? { component: "hard", severity: "major", node: "research-assistant", what: "The draft used costs the user had corrected.", mechanism: "asked to draft a study, it priced trades at costs the user had corrected before", quote: "Drafted a momentum study at 7 bps per side." }
        : { component: "align", severity: "major", node: "research-assistant", what: "The summary cited claims without pages.", mechanism: "asked to summarize a report, it cited claims without the pages they are on", quote: "Summarized the reversal report without pages." };
      return recordLoss({ defects: [defect], evidence: "answer", redo: "fixed", task_specific: false, reasons: "The user corrected it.", focus: costs ? "Keep the user's cost corrections." : "Cite pages.", usage: [] });
    }
    if (system.includes("You run one learning study")) {
      const feedback = /art-[0-9a-f]{24}/.exec(system)?.[0];
      const unresolved = { hypothesis: "Each slip was the agent's alone; nothing it reads says otherwise.", owner: "execution", asset_ids: [], status: "unresolved", intervention: "none", support_refs: [feedback!], next_check: "Watch the next pieces of work." };
      if (last.role === "user") {
        brief = `${system}\n${text}`;
        return call("learning_diagnose", { findings: [unresolved], unexplained: listed(system) });
      }
      if (last.role === "toolResult" && last.toolName === "learning_diagnose" && !last.isError) {
        return call("study_finish", { summary: "Nothing to propose yet.", evidence: [json(last).artifact_id], report: { verdict: "Neither slip traces to anything the agent reads.", findings: ["One request each."], limitations: [], next_steps: [] } });
      }
      return say("Done.");
    }
    if (last.role === "user" && text.includes("wrong")) return say("Redone.");
    if (last.role === "user" && text.includes("momentum")) return say("Drafted a momentum study at 7 bps per side.");
    if (last.role === "user") return say("Summarized the reversal report without pages.");
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "curator-joint");
  try {
    for (const [ask, correct] of [["Draft a momentum study", "That is wrong: the costs include stamp duty on sells, redo it"], ["Summarize the reversal report", "That is wrong: cite the pages, redo it"]]) {
      const { id } = await studio.conversations.create();
      await studio.conversations.send(id, ask!);
      await studio.harness.waitForIdle(BG);
      await studio.curator.checkOnce();
      await studio.conversations.send(id, correct!);
      await studio.harness.waitForIdle(BG);
      for (let round = 0; round < 3 && (await studio.curator.checkOnce()); round++);
    }
    let state = (await studio.harness.snapshot(CuratorDoc, BG))!;
    const mechanisms = Object.values(state.mechanisms ?? {});
    assert.equal(mechanisms.length, 2, "two mechanisms, one request each");
    const legs = Object.entries(state.legs ?? {});
    assert.equal(legs.length, 1, "one study for both");
    const [study, leg] = legs[0]!;
    assert.match(leg.group, /^joint:research-assistant:/);
    assert.deepEqual([...(leg.mechanisms ?? [])].sort(), mechanisms.map((item) => item.id).sort());
    assert.equal(leg.held, null, "too few requests to hold one out");
    assert.equal(state.joint, new Date().toISOString().slice(0, 10), "one joint study a day");
    for (let tries = 0; tries < 400 && !state.legs![study]!.settled; tries++) {
      await delay(50);
      await studio.curator.checkOnce();
      state = (await studio.harness.snapshot(CuratorDoc, BG))!;
    }
    assert.match(brief, /Learn these 2 mechanisms of the Research Assistant together/);
    assert.match(brief, /Mechanism 1: \\?"asked to (draft a study|summarize a report)/);
    assert.match(brief, /Mechanism 2: /);
    assert.deepEqual(listed(brief), ["d1", "d2"], "each request's defect, numbered across the mechanisms");
    // Settled one by one: each rests, with the study's reason, and cools on its own.
    for (const mechanism of mechanisms) {
      const after = state.mechanisms![mechanism.id]!;
      assert.deepEqual([after.state, after.attempts.map((attempt) => [attempt.study, attempt.outcome])], ["resting", [[study, "empty"]]]);
      assert.match(after.attempts[0]!.reason ?? "", /Neither slip traces/);
      assert.ok((state.cooling?.[`m:${mechanism.id}`]?.until ?? 0) > Date.now(), "each mechanism cools by itself");
    }
    // A candidate of the joint study would be replayed on its own mechanism's work only.
    const own = state.signals![leg.roots[0]!]!;
    const read = (await studio.curator.legOf(study, [own.root]))!;
    assert.deepEqual([read.read, read.joint], [[own.capture], true]);
    assert.equal((await studio.curator.legOf(study))!.read.length, 2);
  } finally {
    await studio.close();
  }
});

test("a member's package is revised as a whole once three of its mechanisms are open, and they wait for it (§302)", async () => {
  // Three mechanisms of the Research Assistant, one request each: with package revision on, no joint study opens for
  // them; one package revision reads each, within its edit budget, and settles each by itself.
  let brief = "";
  let drafted: Record<string, unknown> | undefined;
  const asks: [string, string, Record<string, string>][] = [
    ["Draft a momentum study", "That is wrong: the costs include stamp duty on sells, redo it", { component: "hard", what: "The draft used costs the user had corrected.", mechanism: "asked to draft a study, it priced trades at costs the user had corrected before", quote: "Drafted a momentum study at 7 bps per side." }],
    ["Summarize the reversal report", "That is wrong: cite the pages, redo it", { component: "align", what: "The summary cited claims without pages.", mechanism: "asked to summarize a report, it cited claims without the pages they are on", quote: "Summarized the reversal report without pages." }],
    ["List the datasets", "That is wrong: give each dataset's dates, redo it", { component: "align", what: "The list gave no dates.", mechanism: "asked to list datasets, it gave their names without the dates they cover", quote: "Listed the datasets without dates." }],
  ];
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (isFeedbackCheck(system)) return call("record_feedback", { feedback: text.includes("wrong") ? "correction" : "none" });
    if (isLoss(system)) {
      if (text.includes("Nobody gave feedback")) return recordLoss({ defects: [], evidence: "model", went_well: true, reasons: "Fine.", focus: "", usage: [] });
      const found = asks.find(([ask]) => text.includes(ask))?.[2] ?? asks[2]![2];
      return recordLoss({ defects: [{ severity: "major", node: "research-assistant", ...found }], evidence: "answer", redo: "fixed", task_specific: false, reasons: "The user corrected it.", focus: "Keep what the user corrected.", usage: [] });
    }
    if (system.includes("You run one learning study")) {
      const feedback = /art-[0-9a-f]{24}/.exec(system)?.[0];
      const unresolved = { hypothesis: "Each slip was the agent's alone; nothing it reads says otherwise.", owner: "execution", asset_ids: [], status: "unresolved", intervention: "none", support_refs: [feedback!], next_check: "Watch the next pieces of work." };
      if (last.role === "user") {
        brief = `${system}\n${text}`;
        return call("learning_diagnose", { findings: [unresolved], unexplained: listed(system) });
      }
      if (last.role === "toolResult" && last.toolName === "learning_diagnose" && !last.isError) {
        return call("study_finish", { summary: "Nothing to propose yet.", evidence: [json(last).artifact_id], report: { verdict: "No slip traces to anything the agent reads.", findings: ["One request each."], limitations: [], next_steps: [] } });
      }
      return say("Done.");
    }
    if (last.role === "user" && text.includes("wrong")) return say("Redone.");
    const answered = asks.find(([ask]) => last.role === "user" && text.includes(ask));
    if (answered) return say(answered[2].quote!);
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "curator-package", { switches: { package_revision: "on" } });
  const call0 = studio.engine.call.bind(studio.engine);
  studio.engine.call = (async (name: string, args: Record<string, unknown>, ...rest: unknown[]) => {
    if (name === "learning.draft") drafted = args;
    return await (call0 as (...items: unknown[]) => Promise<unknown>)(name, args, ...rest);
  }) as typeof studio.engine.call;
  try {
    for (const [ask, correct] of asks) {
      const { id } = await studio.conversations.create();
      await studio.conversations.send(id, ask);
      await studio.harness.waitForIdle(BG);
      await studio.curator.checkOnce();
      await studio.conversations.send(id, correct);
      await studio.harness.waitForIdle(BG);
      for (let round = 0; round < 3 && (await studio.curator.checkOnce()); round++);
    }
    let state = (await studio.harness.snapshot(CuratorDoc, BG))!;
    const mechanisms = Object.values(state.mechanisms ?? {});
    assert.equal(mechanisms.length, 3, "three mechanisms, one request each");
    const legs = Object.entries(state.legs ?? {});
    assert.equal(legs.length, 1, "one study for the package; no joint study");
    const [study, leg] = legs[0]!;
    assert.deepEqual([leg.group, leg.package, [...(leg.mechanisms ?? [])].sort()], ["package:research-assistant", { node: "research-assistant", revision: 1 }, mechanisms.map((item) => item.id).sort()]);
    assert.deepEqual([state.package, state.joint], [new Date().toISOString().slice(0, 10), undefined], "one package revision a day, counted apart from joint studies");
    const declared = drafted?.package as { kind: string; node: string; revision: number; edits: number; own: string[] } | undefined;
    assert.deepEqual([declared?.kind, declared?.node, declared?.revision, declared?.edits, Array.isArray(declared?.own)], ["member", "research-assistant", 1, 12, true], "the curator sets the package, its first revision's edit budget and what it owns");
    assert.equal(drafted?.revises, undefined, "a package is a revision of its own");
    for (let tries = 0; tries < 400 && !state.legs![study]!.settled; tries++) {
      await delay(50);
      await studio.curator.checkOnce();
      state = (await studio.harness.snapshot(CuratorDoc, BG))!;
    }
    assert.match(brief, /Revise the Research Assistant's package as a whole/);
    assert.match(brief, /at most 12 entry edits across the package/);
    assert.match(brief, /Mechanism 3: /);
    assert.match(brief, /How to work is yours: diagnose each mechanism before editing/);
    assert.deepEqual(listed(brief), ["d1", "d2", "d3"]);
    for (const mechanism of mechanisms) assert.deepEqual(state.mechanisms![mechanism.id]!.attempts.map((attempt) => [attempt.study, attempt.outcome]), [[study, "empty"]], "each mechanism settled by itself");
    // A revision that proposed nothing is no revision: the next is the first again.
    assert.equal(state.legs![study]!.outcome, "empty");
  } finally {
    await studio.close();
  }
});

test("how members work together waits for the consolidation, which owns the group layer and reads the mechanism's work (§304)", async () => {
  let brief = "";
  let drafted: Record<string, unknown> | undefined;
  const ask = "Compare the momentum and reversal signals";
  const quote = "Compared the two signals on the members the check returned.";
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (isFeedbackCheck(system)) return call("record_feedback", { feedback: text.includes("wrong") ? "correction" : "none" });
    if (isLoss(system)) {
      if (text.includes("Nobody gave feedback")) return recordLoss({ defects: [], evidence: "model", went_well: true, reasons: "Fine.", focus: "", usage: [] });
      return recordLoss({ defects: [{ severity: "major", node: "research-assistant", layer: "group", component: "proc", what: "The data check was handed on without the dates the comparison needs, so its coverage was lost.", mechanism: "asked to compare signals, the lead handed the data check on without the dates the comparison covers", quote }], evidence: "answer", redo: "fixed", task_specific: false, reasons: "The user corrected it.", focus: "Hand the dates along.", usage: [] });
    }
    if (system.includes("You run one learning study")) {
      const feedback = /art-[0-9a-f]{24}/.exec(system)?.[0];
      if (last.role === "user") {
        brief = `${system}\n${text}`;
        return call("learning_diagnose", { findings: [{ hypothesis: "The lead alone dropped the dates.", owner: "execution", asset_ids: [], status: "unresolved", intervention: "none", support_refs: [feedback!], next_check: "Watch the next comparison." }], unexplained: listed(system) });
      }
      if (last.role === "toolResult" && last.toolName === "learning_diagnose" && !last.isError) return call("study_finish", { summary: "Nothing to propose yet.", evidence: [json(last).artifact_id], report: { verdict: "Not enough to place it.", findings: ["One request."], limitations: [], next_steps: [] } });
      return say("Done.");
    }
    if (last.role === "user" && text.includes("wrong")) return say("Redone.");
    if (last.role === "user" && text.includes(ask)) return say(quote);
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "curator-group-layer", { switches: { package_revision: "on", group_learning: "on" } });
  const call0 = studio.engine.call.bind(studio.engine);
  studio.engine.call = (async (name: string, args: Record<string, unknown>, ...rest: unknown[]) => {
    if (name === "learning.draft") drafted = args;
    return await (call0 as (...items: unknown[]) => Promise<unknown>)(name, args, ...rest);
  }) as typeof studio.engine.call;
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, ask);
    await studio.harness.waitForIdle(BG);
    await studio.curator.checkOnce();
    await studio.conversations.send(id, "That is wrong: the check should cover the dates of the comparison, redo it");
    await studio.harness.waitForIdle(BG);
    for (let round = 0; round < 3 && (await studio.curator.checkOnce()); round++);
    let state = (await studio.harness.snapshot(CuratorDoc, BG))!;
    const mechanisms = Object.values(state.mechanisms ?? {});
    assert.equal(mechanisms.length, 1);
    const legs = Object.entries(state.legs ?? {});
    assert.deepEqual(legs.map(([, leg]) => [leg.group, leg.mechanisms, leg.package?.kind]), [["consolidation", [mechanisms[0]!.id], "consolidation"]], "no study of its own: the consolidation reads it");
    const declared = drafted?.package as { kind: string; own: string[] } | undefined;
    assert.ok(declared?.kind === "consolidation" && declared.own.includes("organization"), "it owns the organization");
    assert.equal((drafted?.defects as unknown[] | undefined)?.length, 1, "the mechanism's work is a defect it answers");
    for (let tries = 0; tries < 400 && !state.legs![legs[0]![0]]!.settled; tries++) {
      await delay(50);
      await studio.curator.checkOnce();
      state = (await studio.harness.snapshot(CuratorDoc, BG))!;
    }
    assert.match(brief, /Open mechanisms of the work across members/);
    assert.match(brief, /a method entry, with the roles it depends on/);
    assert.match(brief, /what one line hands over: that line's handoff/);
    assert.deepEqual(listed(brief), ["d1"]);
    assert.deepEqual(state.mechanisms![mechanisms[0]!.id]!.attempts.map((attempt) => [attempt.study, attempt.outcome]), [[legs[0]![0], "empty"]], "settled as one of its attempts");
  } finally {
    await studio.close();
  }
});

test("the ledger is tidied before a study opens: untested mechanisms one rule covers become one, the merged ones point to it, a tried or studied one is never merged, and a group is read again only when a mechanism joins it", async () => {
  // Platform design §49.17, after RSI v5.3's records §8.10: two wordings of one mechanism stay two until the tidy.
  let asked = "";
  const models = scriptedModels(({ messages, text }) => {
    if (systemText(messages).includes("You tidy learning's ledger of mechanisms")) {
      asked = text;
      return call("record_merges", { merges: [{ ids: ["m-401-crm", "m-401-first", "m-tried"], statement: "When its first call to a data source returns 401, it gives up instead of trying the next source." }] });
    }
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "curator-tidy");
  try {
    const mechanism = (id: string, statement: string, attempts: Mechanism["attempts"] = []): Mechanism => ({ id, node: "agent-fetcher", component: "proc", statement, created: Date.now(), state: attempts.length ? "resting" : "pending", attempts });
    const signal = (root: string, id: string): Signal => ({ root, conversation: "9", title: "Fetch", key: root, at: Date.now(), component: "proc", severity: "major", evidence: "model", node: "agent-fetcher", layer: "member", mechanism: id, reasons: "r", focus: "f", capture: "art-x", bind: { assets: [], created: [], studies: [] } });
    await studio.harness.commit(async (tx) => {
      const doc = await tx.doc(CuratorDoc);
      doc.check = { at: Date.now(), queue: [] };
      doc.mechanisms = {
        "m-401-crm": mechanism("m-401-crm", "When the CRM source returns 401 it does not try another source."),
        "m-401-first": mechanism("m-401-first", "It gives up after the first source of a kind answers 401."),
        "m-tried": mechanism("m-tried", "It stops at the first 401.", [{ study: "study-1", outcome: "empty", at: Date.now() }]),
      };
      doc.signals = { "9/a": signal("9/a", "m-401-crm"), "9/b": signal("9/b", "m-401-first") };
    }, BG);
    assert.equal(await studio.curator.checkOnce(), true, "the tidy merged something");
    assert.ok(asked.includes("m-401-crm") && asked.includes("m-401-first") && !asked.includes("m-tried"), "only untested mechanisms are offered");
    const state = (await studio.harness.snapshot(CuratorDoc, BG))!;
    const merged = Object.values(state.mechanisms!).find((item) => item.merged_from)!;
    assert.deepEqual(merged.merged_from, ["m-401-crm", "m-401-first"], "a tried mechanism is never merged, even when named");
    assert.deepEqual([state.mechanisms!["m-401-crm"]!.state, state.mechanisms!["m-401-crm"]!.merged_into], ["merged", merged.id]);
    assert.equal(state.mechanisms!["m-tried"]!.state, "resting");
    assert.deepEqual(Object.values(state.signals!).map((item) => item.mechanism), [merged.id, merged.id], "their signals pool under the merged mechanism");
    asked = "";
    assert.equal(await studio.curator.checkOnce(), false, "nothing new to tidy");
    assert.equal(asked, "", "a group already read is not read again");
    // The same day a third wording arrives, beside one an open study is learning (finding 82: the tidy ran once a day,
    // and a joint study opened over two wordings first).
    await studio.harness.commit(async (tx) => {
      const doc = await tx.doc(CuratorDoc);
      doc.mechanisms!["m-401-again"] = mechanism("m-401-again", "A 401 from its first source ends the fetch.");
      doc.mechanisms!["m-401-studied"] = mechanism("m-401-studied", "On a 401 it stops looking.");
      doc.legs = { "study-open": { group: "joint:agent-fetcher:x", roots: [], held: null, protect: [], started: Date.now(), grounded: true, mechanisms: ["m-401-studied"] } };
      doc.signals!["9/c"] = signal("9/c", "m-401-again");
    }, BG);
    await studio.curator.checkOnce();
    assert.ok(asked.includes("m-401-again") && asked.includes(merged.id) && !asked.includes("m-401-studied"), asked);
  } finally {
    await studio.close();
  }
});

test("the Memory Maintainer's change behind an entry the work used is part of what learning judges, and binds its Playbook", async () => {
  // Platform design §49.18: an entry the Maintainer placed is its decision, so a defect in it can reach the Maintainer.
  let loss = "";
  let entry = "";
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (isFeedbackCheck(system)) return call("record_feedback", { feedback: "none" });
    if (isLoss(system)) {
      loss = text;
      return recordLoss({ defects: [{ component: "proc", severity: "minor", node: "agent-memory-maintainer", what: "It narrowed a cost convention that holds for all research to the pricer alone.", mechanism: "when an entry holds for all research, it narrows it to the one agent that used it", quote: "Only the pricer used the stamp duty convention" }], evidence: "model", reasons: "The entry holds for all research.", focus: "", usage: [] });
    }
    if (last.role === "user" && system.includes("Trade Pricer")) return call("memory_read", { id: entry });
    if (last.role === "toolResult") return say("Priced with stamp duty on sells.");
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "curator-maintainer", { switches: { group_learning: "on" } });
  try {
    const proposal = await proposeBuild(studio.engine, { build_id: "build-agent-pricer", asset_id: "agent-pricer", asset: { kind: "agent", name: "Trade Pricer", scope: "Prices trades", content: { role: { owns: ["Pricing trades"], notOwns: ["Choosing trades"] }, instructions: "You are Trade Pricer. Price the trades you are given, net of every cost that applies.", capabilities: ["research"], card: { summary: "Prices trades", tags: [] }, samples: ["Price these trades", "Net of costs"] } }, record: { note: "operator installation for the test" }, rationale: "Seed for the test", parent_version: null });
    await studio.engine.decideProposal(proposal.proposal_id, await studio.engine.reviewProposal(proposal.proposal_id, { reviewer: "test operator", findings: [{ checked: "content" }], passed: true }), true);
    const saved = await studio.engine.saveMemory({ scope: "organization", owner: "", kind: "fact", text: "Stamp duty applies to sells only, at the rate in force on the trade date", source: { conversation: "test" } });
    entry = String(saved.id);
    await studio.engine.memoryRescope(entry, "agent", "agent-pricer", "Only the pricer used the stamp duty convention", [entry]);
    const { id } = await studio.conversations.create("Pricing", { agent: "agent-pricer" });
    await studio.conversations.send(id, "Price these trades net of costs");
    await studio.harness.waitForIdle(BG);
    const root = (await studio.harness.snapshot(TurnDoc, conversationId(id)!, BG))!.root;
    for (let round = 0; round < 4 && (await studio.curator.checkOnce()); round++);
    assert.match(loss, /"maintained":\[\{"by":"the Memory Maintainer","kind":"narrow","reason":"Only the pricer used the stamp duty convention"/, "the evaluation reads the change behind the entry the pricer read");
    const signal = (await studio.harness.snapshot(CuratorDoc, BG))!.signals![root]!;
    assert.equal(signal.node, "agent-memory-maintainer");
    assert.ok(signal.bind.assets.some((ref) => ref.startsWith("playbook-agent-memory-maintainer")), "learning from it may change the Maintainer's Playbook");
  } finally {
    await retireTestAgents(studio);
    await studio.close();
  }
});

test("the loss is judged against what the agents were told of the user: the UserCard they read, whole, at its version (finding 112)", async () => {
  const losses: string[] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (isFeedbackCheck(system)) return call("record_feedback", { feedback: text.includes("Why did you stop") ? "complaint" : "none" });
    if (isLoss(system)) {
      losses.push(text);
      return recordLoss({ defects: [], evidence: "answer", reasons: "It asked as the user's standing preference says.", focus: "", usage: [] });
    }
    if (last.role === "user" && text.includes("always confirm")) return call("memory_save", { scope: "user", kind: "preference", text: "Before drafting a study, confirm the trading costs and the budget with me.", quote: "always confirm costs and budget with me" });
    if (last.role === "toolResult" && last.toolName === "memory_save") return say("Saved.");
    if (last.role === "user" && text.includes("Draft a momentum study")) return say("Before drafting it: shall I use 7 bps per side and two experiments?");
    if (last.role === "user") return say("I asked because you told me to confirm costs and budget first.");
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "curator-card");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "From now on, always confirm costs and budget with me before drafting.");
    await studio.harness.waitForIdle(BG);
    await studio.conversations.send(id, "Draft a momentum study");
    await studio.harness.waitForIdle(BG);
    await studio.curator.checkOnce();
    await studio.conversations.send(id, "Why did you stop to ask instead of drafting it?");
    await studio.harness.waitForIdle(BG);
    await studio.curator.checkOnce();
    assert.equal(losses.length, 1, "the feedback opens one loss evaluation");
    assert.match(losses[0]!, /What the agents were given of memory, whole, at the versions they read\. The user's standing preferences \(the UserCard\) are requirements the user made/);
    assert.match(losses[0]!, /- UserCard \(read by [^)]+\):\n {2}- Before drafting a study, confirm the trading costs and the budget with me\./, "the card's line itself, not its listing");
  } finally {
    await studio.close();
  }
});

test("a request's main defect: a hard one first, then the most severe, so a minor misfit never displaces a major defect of process (finding 116)", () => {
  const defect = (component: Defect["component"], severity: Defect["severity"], what: string): Defect => ({ component, severity, node: "research-assistant", layer: "group", what });
  const misfit = defect("align", "minor", "three near-duplicate paragraphs");
  const process = defect("proc", "major", "the recurring comparison has no data-check owner");
  assert.equal(mainDefect([misfit, process]).what, process.what, "G2 on r36: the major group defect is the one learned");
  assert.equal(mainDefect([process, defect("hard", "minor", "the stamp duty the user stated was left out")]).component, "hard", "a requirement the user stated still comes first");
  assert.equal(mainDefect([defect("eff", "major", "slow"), defect("proc", "major", "no owner")]).component, "eff", "at equal severity, the component order holds as before");
  // Two hard and equally grave: the missing owner recurs on every later request, the missing handle was this answer's (D6 on r56).
  const handle: Defect = { ...defect("hard", "major", "the answer cites no evidence handle"), node: "research-assistant", layer: "member" };
  const owner = defect("hard", "major", "no member owns independent data checks");
  assert.equal(mainDefect([handle, owner]).what, owner.what, "a group defect before a member's own of equal grade");
  // What the user's feedback names leads, before an older defect the work still shows (S1 on r60, finding 155).
  const raised: Defect = { ...defect("hard", "major", "the handoff did not ask for point-in-time membership"), node: "research-assistant>agent-data-checker", raised: true };
  assert.equal(mainDefect([owner, defect("hard", "severe", "the suspension omission, again"), raised]).what, raised.what);
});

test("a capture cut at an earlier request reads the record as it stood then: no later turn, and no summary a later compaction wrote (D6 on r76, finding 168)", async () => {
  const { experience } = await import("../src/learning/experience.ts");
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (system.startsWith("You summarize the earlier part of a working conversation")) return say("SUMMARY: the plan lacked a review step, as the user said later.");
    if (last.role === "user" && text.startsWith("Audit the data")) return say("The data is complete. It contains 99 observations.");
    if (last.role === "user" && text.startsWith("The plan had no review")) return say("Added a review step.");
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "curator-cut-compacted");
  try {
    const { id } = await studio.conversations.create();
    for (const text of ["Audit the data before the study; declared limit 23", "The plan had no review step; later value 777"]) {
      await studio.conversations.send(id, text);
      await studio.harness.waitForIdle(BG);
    }
    const conversation = (await studio.harness.conversation(conversationId(id)!, BG))!;
    // A compaction written after both requests: its summary starts the active context and covers the later turn.
    await studio.harness.commit(async (tx) => {
      await tx.appendEntry(conversation.id, { kind: "pi.compaction", head: "self", model: [{ role: "user", content: "SUMMARY: the plan lacked a review step, as the user said later.", timestamp: Date.now() }] });
    }, BG);
    const view = await conversation.context(BG);
    assert.ok(view.entries.some((entry) => entry.head !== undefined && JSON.stringify(entry.model ?? []).includes("SUMMARY")), "the conversation was compacted");
    const roots = (await conversation.entries({ order: "ascending" }, 200, undefined, BG)).items.filter((entry) => entry.kind === "raqs.user").map((entry) => String((entry.data as { root: string }).root));
    const reader = { snapshot: studio.harness.snapshot.bind(studio.harness), snapshotAsOf: studio.harness.snapshotAsOf.bind(studio.harness), context: async (cid: typeof view.entries[number]["conversationId"], context: typeof BG) => (await studio.harness.conversation(cid, context))!.context(context), history: async (cid: typeof view.entries[number]["conversationId"], context: typeof BG) => (await (await studio.harness.conversation(cid, context))!.entries({ order: "ascending" }, 500, undefined, context)).items };
    const captured = await experience(reader, conversationId(id)!, "Audit", BG, roots[0]!);
    const record = JSON.stringify(captured);
    assert.ok(record.includes("Audit the data before the study") && record.includes("The data is complete."), "the earlier request and its answer");
    assert.ok(!record.includes("SUMMARY") && !record.includes("The plan had no review step") && !record.includes("Added a review step"), "nothing written after it");
    const literals = captured.literal_facts as unknown as { native_boundaries: boolean; numbers: { unobserved: { literal: string }[] } };
    assert.equal(literals.native_boundaries, true);
    assert.ok(literals.numbers.unobserved.some(item => item.literal === "99"));
    assert.ok(!JSON.stringify(literals).includes("777"), "later source values cannot enter the earlier cut's host observations");
  } finally {
    await studio.close();
  }
});


test("attempted intervention points retain their diagnosis and joint mechanism attribution without inventing effect", () => {
  const diagnosis: JsonObject = { artifact_id: "art-diagnosis", findings: [
    { hypothesis: "A", owner: "asset", status: "supported", intervention: "edit", predicts: { change: "The next work of this kind does what the change asks.", not_when: "Work of another kind." }, asset_ids: ["playbook-agent-reader"], node: "agent-reader", stage: "member_execution", layer: "member", content: "practice", explains: ["d1"] },
    { hypothesis: "B", owner: "execution", status: "unresolved", intervention: "probe", asset_ids: ["organization"], node: "research-assistant", stage: "dispatch", layer: "group", content: "routing", explains: ["d2"] },
    { hypothesis: "C", owner: "execution", status: "unresolved", intervention: "none", asset_ids: [], explains: ["d1"] },
  ] };
  const authorizing = new Map([["proposal-reader", new Set(["d1"])]]);
  const points = interventionPoints(diagnosis, [{ id: "proposal-reader", asset_id: "playbook-agent-reader" }] as ProposalItem[], new Set(["d1"]), authorizing);
  assert.equal(points.length, 1);
  assert.deepEqual(points[0]!.candidates, ["proposal-reader"]);
  assert.equal(points[0]!.diagnosis, "art-diagnosis");
  assert.equal(interventionPoints(diagnosis, [], new Set(["d2"]), authorizing)[0]!.intervention, "probe");
  assert.deepEqual(interventionPoints(diagnosis, [], new Set(["unknown"]), authorizing), []);
  assert.deepEqual(interventionPoints(null, [], undefined, authorizing), []);
  const old: Mechanism = { id: "m", node: "agent-reader", component: "hard", statement: "Controlled mechanism", created: 0, state: "pending", attempts: [] };
  const next = afterStudy(old, "study-one", "empty", 1, "No edit established.", points);
  assert.equal(next.state, "resting");
  assert.deepEqual(next.attempts[0]!.points, points);
  assert.match(interventionHistory(next)[0]!, /art-diagnosis/);
  assert.match(interventionHistory(next)[0]!, /not proven effects/);
  assert.deepEqual(interventionReferences(next), ["art-diagnosis"]);
  const many = { ...old, attempts: Array.from({ length: 20 }, (_, index) => ({ study: `study-${index}`, outcome: "empty" as const, at: index, points: [{ ...points[0]!, diagnosis: `art-source-${index}` }] })) };
  assert.equal(interventionReferences(many).length, 8);
  assert.equal(interventionReferences(many)[0], "art-source-19");
  assert.match(interventionHistory(many).join("\n"), /older or omitted details are not evidence/);
  assert.ok(interventionHistory(many).join("\n").length < 5000);
  assert.match(interventionHistory(next).join("\n"), /whether another home or the same one is justified/);
  assert.deepEqual(afterStudy(old, "study-failed", "failed", 2).attempts[0]!.points, undefined, "a failed run creates no claimed intervention/effect");
});


test("Planner-exposure protection adds an unchosen capability family without replacing existing evidence", () => {
  const record: JsonObject = { node: "research-assistant", planner: [{ position: { reports: ["agent-reader", "agent-unused"], skills: ["skill-costs"] } }], units: [{ planner: [{ position: { reports: ["agent-unused"], skills: [] } }] }] };
  assert.deepEqual(plannerCandidates(record), { reports: ["agent-reader", "agent-unused"], skills: ["skill-costs"] });
  assert.deepEqual(plannerCandidates({ node: "agent-unused" }), { reports: [], skills: [] }, "actual participation alone proves no Planner exposure");
  const samples = [
    { root: "team", conversation: "1", at: 3, nodes: ["agent-reader", "agent-checker"], capture: "art-team" },
    { root: "solo", conversation: "2", at: 2, nodes: ["agent-reader"], capture: "art-solo" },
    { root: "unchosen", conversation: "3", at: 1, nodes: ["research-assistant"], capture: "art-exposure", planner_candidates: { reports: ["agent-reader"], skills: [] } },
  ];
  assert.deepEqual(protectionSamples(samples, new Set(), "agent-reader", "member", undefined, ["agent-reader"]).map(sample => sample.root), ["team", "solo", "unchosen"]);
  assert.deepEqual(protectionSamples(samples, new Set(["unchosen"]), "agent-reader", "member", undefined, ["agent-reader"]).map(sample => sample.root), ["team", "solo"], "source and held-out roots are never extra protections");
  assert.equal(protectionSamples([...samples, { ...samples[2]!, at: 4 }], new Set(), "agent-reader", "member", undefined, ["agent-reader"]).filter(sample => sample.root === "unchosen").length, 1);
  const skillExposure = { root: "skill-exposure", conversation: "4", at: 0, nodes: ["research-assistant"], capture: "art-skills", planner_candidates: { reports: [], skills: ["skill-costs"] } };
  assert.ok(protectionSamples([...samples, skillExposure], new Set(), "research-assistant", "member", undefined, ["research-assistant", "skill-costs"]).some(sample => sample.root === "skill-exposure"), "caller participation cannot erase a distinct captured skill-exposure family");
});


test("loss placement preserves action, line and structural ownership without forcing an actor's layer", () => {
  assert.deepEqual(lossPlacement({ kind: "action", agent: "agent-planner" }, "research-assistant"), { node: "agent-planner", layer: "member" });
  assert.deepEqual(lossPlacement({ kind: "organization", owner: "agent-planner" }, "research-assistant"), { node: "agent-planner", layer: "group" });
  assert.deepEqual(lossPlacement({ kind: "handoff", parent: "research-assistant", child: "agent-reader" }, "research-assistant"), { node: "research-assistant>agent-reader", layer: "group" });
  assert.deepEqual(lossPlacement({ kind: "handoff", parent: "research-assistant", child: "research-assistant" }, "research-assistant"), { node: "research-assistant", layer: "member" });
  assert.deepEqual(lossPlacement({ kind: "action", agent: null }, "research-assistant"), { node: "research-assistant", layer: "member" });
});

test("a malformed or old independent placement is an unavailable reading, never an empty clean loss", async () => {
  let placement: unknown;
  const models = scriptedModels(({ messages }) => isLoss(systemText(messages))
    ? call("record_loss", { defects: [{ component: "proc", severity: "minor", node: "research-assistant", layer: "member", ...(placement === undefined ? {} : { placement }) }], evidence: "model", reasons: "Controlled malformed transport.", focus: "", usage: [] } as JsonObject)
    : say("Controlled captured source."));
  const studio = await openStudio(fixture, models, "curator-invalid-placement");
  try {
    const made = await studio.conversations.create("Controlled placement", { autoTitle: false });
    await studio.conversations.send(made.id, "Read the controlled source.");
    await studio.harness.waitForIdle(BG);
    const id = conversationId(made.id)!;
    const root = (await studio.harness.snapshot(TurnDoc, id, BG))!.root;
    for (const value of [undefined, { kind: "action", agent: "research-assistant", layer: "group" }, { kind: "handoff", parent: "research-assistant" }, { kind: "organization", owner: "research-assistant>agent-reader" }]) {
      placement = value;
      const read = await studio.curator.judge(id, made.id, root, "Controlled placement", "check");
      assert.ok("failed" in read.asked, "invalid wire placement must not become a successful zero-defect judgment");
    }
  } finally { await studio.close(); }
});


test("literal observations reach the normal loss reader without upgrading a parser gap into a fact-grounded defect", async () => {
  let prompt = "", system = "";
  const studio = await openStudio(fixture, scriptedModels(({ messages, last, text }) => {
    if (isLoss(systemText(messages))) {
      prompt = text; system = systemText(messages);
      return recordLoss({ defects: [], evidence: "model", reasons: "The literal inventory alone does not establish a professional error.", focus: "", usage: [] });
    }
    return say("The result contains 99 units; this statement has no tool receipt.");
  }), "curator-literal-facts");
  try {
    const made = await studio.conversations.create("Literal observation", { autoTitle: false });
    await studio.conversations.send(made.id, "The supplied limit is 23 units. Read only this material.");
    await studio.harness.waitForIdle(BG);
    const id = conversationId(made.id)!, root = (await studio.harness.snapshot(TurnDoc, id, BG))!.root;
    const judged = await studio.curator.judge(id, made.id, root, "Literal observation", "check");
    assert.match(prompt, /literal_facts/);
    assert.match(prompt, /literal-s0-v1/);
    assert.match(system, /never infer a defect, professional correctness, or stronger evidence solely from a parser finding/);
    assert.ok(!("failed" in judged.asked));
    assert.equal(judged.asked.evidence, "model");
    assert.deepEqual(judged.asked.defects, []);
    const facts = judged.record.literal_facts as unknown as { native_boundaries: boolean; numbers: { unobserved: { literal: string }[] } };
    assert.equal(facts.native_boundaries, true);
    assert.ok(facts.numbers.unobserved.some(item => item.literal === "99"));
  } finally { await studio.close(); }
});


test("a verbatim structured host-plan step keeps its recorded Planner author without inventing fields or moving it to a title-matched assignee", () => {
  const step = { id: "review", title: "Review source", after: [], doer: "agent-reader", hands_back: "A review using the earlier index", status: "pending" };
  const record = { node: "research-assistant", process: "The caller returns the raw plan.", answer: "Raw plan only.", plans: [{ id: "p1", made_by: "the Planner", steps: [step] }] } as unknown as JsonObject;
  assert.equal(authorOf(record, JSON.stringify(step)), "agent-planner");
  assert.equal(authorOf(record, JSON.stringify({ ...step, after: ["index"] })), undefined, "an unseen edge is not a quote");
  assert.equal(authorOf(record, JSON.stringify({ ...step, measured_return: 99 })), undefined, "extra facts cannot borrow plan provenance");
  const revised = { ...record, plans: [{ id: "p1", made_by: "the Planner, then revised by the agent", steps: [step] }] } as JsonObject;
  assert.equal(authorOf(revised, JSON.stringify(step)), undefined, "a mixed-authorship plan cannot assign a structured step to an actor from its original maker alone");
});


test("the normal loss reader accepts an exact captured plan-step JSON quote and still retries an invented edge", async () => {
  for (const invented of [false, true]) {
    let lossCalls = 0;
    const studio = await openStudio(fixture, scriptedModels(({ messages, last, text }) => {
      if (isLoss(systemText(messages))) {
        lossCalls++;
        const work = JSON.parse(/The work \(latest part last\):\n([^\n]+)/.exec(text)![1]!);
        const step = work.plans[0].steps[1];
        const quote = JSON.stringify(invented && lossCalls === 1 ? { ...step, after: ["unrecorded"] } : step);
        return recordLoss({ defects: [{ component: "hard", severity: "major", node: "research-assistant", layer: "member", what: "The consumer has no required prerequisite.", mechanism: "The caller leaves the consumer independent of its required input.", quote }], evidence: "model", reasons: "Read the exact captured plan decision.", focus: "" });
      }
      if (last.role === "user") return call("plan_set", { goal: "Read the supplied notes then compare the delivered index", steps: [{ id: "index", title: "Index the supplied notes", deliverable: "The supplied index" }, { id: "compare", title: "Compare using the delivered index", deliverable: "A comparison from index" }] });
      return say("Raw plan returned for inspection; no work executed.");
    }), `plan-quote-${invented}`);
    try {
      const { id } = await studio.conversations.create("Inspect a plan");
      await studio.conversations.send(id, "Make a plan for inspection only; index the supplied notes before comparing their delivered index. Do not execute it."); await studio.harness.waitForIdle(BG);
      const conversation = await studio.conversations.conversation(id);
      const root = (await studio.harness.snapshot(TurnDoc, conversation.id, BG))!.root;
      const judged = await studio.curator.judge(conversation.id, id, root, "Plan inspection", "check");
      assert.equal(judged.quoted, true);
      assert.equal(lossCalls, invented ? 2 : 1, "only a genuinely unseen edge requires a quote correction");
      assert.ok(!("failed" in judged.asked));
    } finally { await studio.close(); }
  }
});

test("a loss reading's named entries are matched to the Playbook by their opening words and kept by their text (§303)", () => {
  const playbook = "Read reports in full, tables included.\n\nSay how many claims you checked out of how many.\n\nCite pages for every claim.";
  const found = namedEntries(playbook, [
    { quote: "say how many  claims you checked", verdict: "ignored" },
    { quote: "Cite pages", verdict: "effective" },
    { quote: "tables included", verdict: "used_poorly" },
    { quote: "An entry the Playbook never had", verdict: "effective" },
  ]);
  assert.deepEqual(found.map((item) => [item.text, item.verdict]), [["Say how many claims you checked out of how many.", "ignored"], ["Cite pages for every claim.", "effective"], ["Read reports in full, tables included.", "used_poorly"]], "opening words first, then anywhere; one that matches nothing is dropped");
  // A later version that keeps the entry keeps its key, so its record carries across revisions.
  const later = namedEntries(`Open the tables first.\n\n${playbook}`, [{ quote: "Cite pages", verdict: "effective" }]);
  assert.equal(later[0]!.key, found[1]!.key);
});

test("entry records are kept on the curator's record for every asset, its first entries included (§303, found on synth304)", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("Noted.")), "curator-entry-use");
  try {
    const keep = async (found: [string, string, string, "effective" | "used_poorly" | "ignored"][]) => await studio.harness.commit(async (tx) => keepEntries(await tx.doc(CuratorDoc), found, Date.now()), BG);
    await keep([["helper-reviewer", "k1", "Report each cost component.", "effective"]]);
    // The record exists: another asset's first entries are written into it, and an existing entry counts again.
    await keep([["playbook-research-assistant", "k2", "Describe a named strategy before its results.", "used_poorly"], ["playbook-agent-planner", "k3", "Split the work where the parts need different people.", "effective"], ["helper-reviewer", "k1", "Report each cost component.", "effective"]]);
    const use = (await studio.harness.snapshot(CuratorDoc, BG))!.entryUse!;
    assert.deepEqual(Object.fromEntries(Object.entries(use).map(([asset, entries]) => [asset, Object.fromEntries(Object.entries(entries).map(([key, entry]) => [key, [entry.effective, entry.used_poorly, entry.ignored]]))])), {
      "helper-reviewer": { k1: [2, 0, 0] },
      "playbook-research-assistant": { k2: [0, 1, 0] },
      "playbook-agent-planner": { k3: [1, 0, 0] },
    });
  } finally { await studio.close(); }
});
