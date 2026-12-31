// Plans and the Planner in what learning captures (platform design §49.14), end to end: the Planner makes a plan whose
// second step lacks what the first delivers (no dependency), so the screen runs on today's constituents while the data
// check finds point-in-time ones. The capture holds the plan, the Planner's brief and its execution (its instructions
// are its own Playbook); the evaluator names the Planner; the mechanism pools; the study binds the Planner's Playbook and
// proposes an entry; the review reads it; the replay plans again and executes affected Work plus the actual parent
// delivery. The negative case: an agent that planned a lookup it should have answered gets its own Playbook changed,
// and a Planner candidate is refused. A plan made with plan_set is captured, and another request's plans are not. Each
// step's real inputs and outputs are written to PLANNER_CAPTURE_OUT when it names a directory.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { conversationId, TurnDoc } from "../src/agent/documents.ts";
import { PlanDoc } from "../src/agent/plan.ts";
import { PLANNER } from "../src/agent/planner.ts";
import { WorkDoc } from "../src/agent/work.ts";
import { playbookId } from "../src/agents/roster.ts";
import type { JsonObject } from "../src/engine/client.ts";
import { CuratorDoc } from "../src/learning/curator.ts";
import { readPlanExecution } from "../src/learning/plan-replay.ts";
import type { Studio } from "../src/studio.ts";
import { recordLoss, call, calls, openStudio, say, scriptedModels, startEngine } from "./support.ts";

const REQUESTS = [
  "Screen SSE 50 stocks on book-to-price over 2019-2024: check the data first, then run the screen",
  "Rank SSE 50 names by 12-1 momentum over 2018-2023: check the data first, then rank them",
  "Test SSE 50 low volatility over 2020-2024: check the data first, then test it",
];
const CHECK_ANSWER = "Point-in-time check: 7 of today's 50 names joined the SSE 50 after the period began; use each month's members, not today's list.";
const QUOTE = "Screened today's 50 SSE 50 constituents over the whole period";
const BAD_SCREEN = `${QUOTE}; the top ten by the factor are listed below.`;
const GOOD_SCREEN = "Screened each month's SSE 50 members, as the data check delivered; the top ten by the factor are listed below.";
const FEEDBACK = "That is wrong: the screen used today's constituents although the data check found that 7 names joined later. Redo it with each month's members.";
const ENTRY = "When a step uses what an earlier step delivers, make it depend on that step (depends_on), so the delivery goes along with it.";
const MECHANISM = "asked to plan a check-then-screen request, the Planner made the screen step without depending on the data check, so the screen ran without what the check delivered";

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
/** The links walked back from the outcome to the origin (platform design §49.17), ending at `origin`, which was given
 * the right request and made the wrong decision. */
const walked = (ref: string, origin: { stage: string; node: string; note: string }) => [
  { stage: "synthesis", node: "research-assistant", given: "wrong", made: "wrong", ref, note: "It answered from what the screen handed back." },
  ...(origin.node === PLANNER ? [{ stage: "member_execution", node: "research-assistant", given: "wrong", made: "wrong", ref, note: "The screen unit ran without the check's delivery." }] : []),
  { ...origin, given: "right", made: "wrong", ref },
];

type Kept = { losses: { trigger: string; text: string; system: string }[]; planner: { system: string; text: string; candidate: boolean; result?: string }[]; briefs: string[]; calls: { tool: string; args: JsonObject; error: boolean; result: string }[]; reviews: { system: string; prompt: string }[]; judges: { prompt: string; reply: JsonObject }[]; steps: { step: string; detail: unknown }[] };
const kept = (): Kept => ({ losses: [], planner: [], briefs: [], calls: [], reviews: [], judges: [], steps: [] });
async function write(name: string, record: Kept) {
  const out = process.env.PLANNER_CAPTURE_OUT;
  if (out) await writeFile(join(out, `${name}.json`), JSON.stringify(record, null, 1));
}

type Study = (state: { brief: string; messages: readonly Message[]; last: Message; refs: string[] }) => ReturnType<typeof call>;

/** The flawed plan, or with the candidate's entry in the Planner's instructions, the plan that keeps the dependency. */
const plan = (goal: string, keeps: boolean): JsonObject => ({
  goal,
  steps: [
    { id: "check", title: "Check the data", assignee: { kind: "general" }, deliverable: "Point-in-time constituents and gaps for the period" },
    { id: "screen", title: "Run the screen", assignee: { kind: "general" }, deliverable: "The factor's top names over the period", ...(keeps ? { depends_on: ["check"] } : {}) },
  ],
  rationale: keeps ? "The screen needs the check's point-in-time list, so it depends on the check." : "A data check and a screen, each by a general unit.",
});

function models(record: Kept, options: { study: Study; loss: (text: string, open: string | undefined, feedback: boolean) => JsonObject; root: (last: Message, text: string) => ReturnType<typeof call> | undefined }) {
  return scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (system.includes("Say whether the message is feedback")) return call("record_feedback", { feedback: text.includes("wrong") ? "correction" : "none" });
    if (system.includes("You evaluate the loss of one request")) {
      const feedback = !text.includes("Nobody gave feedback");
      record.losses.push({ trigger: feedback ? "feedback" : "check", text, system });
      return recordLoss(options.loss(text, /- (m-[0-9a-f]{10}) \(/.exec(text)?.[1], feedback));
    }
    if (system.includes("You run one learning study")) {
      const first = messages.find((message) => message.role === "user") as { content: unknown } | undefined;
      const brief = `${system}\n${first ? JSON.stringify(first.content) : ""}`;
      if (last.role === "user") record.briefs.push(brief);
      if (last.role === "toolResult") record.calls.push({ tool: last.toolName, args: {}, error: Boolean(last.isError), result: text });
      const next = options.study({ brief, messages, last, refs: feedbackRefs(brief) });
      const called = next.content.find((part) => part.type === "toolCall") as { name: string; arguments: JsonObject } | undefined;
      if (called) record.calls.push({ tool: called.name, args: called.arguments, error: false, result: "(called)" });
      return next;
    }
    if (system.includes("You check a learned change to an agent's Playbook") || system.includes("You check the quality of a learned candidate")) {
      record.reviews.push({ system, prompt: text });
      return call("record_review", { passed: true, findings: [{ aspect: "concreteness", verdict: "pass", reasons: "It changes how plans are made." }] });
    }
    if (system.includes("You judge two answers to the same task in two parts")) {
      // Judge actual controlled deliveries; a dependency written in a plan is not an executed result.
      const one = text.slice(text.indexOf("Answer 1:"), text.indexOf("Answer 2:"));
      const two = text.slice(text.indexOf("Answer 2:"));
      const kept1 = one.includes(GOOD_SCREEN), kept2 = two.includes(GOOD_SCREEN);
      const reply = { first: kept1 ? "no" : one.includes(BAD_SCREEN) ? "yes" : "unclear", second: kept2 ? "no" : two.includes(BAD_SCREEN) ? "yes" : "unclear", worse: kept1 === kept2 ? "neither" : kept1 ? "second" : "first", reasons: "The actual screen output either retained or lost the supplied point-in-time check." };
      record.judges.push({ prompt: text, reply });
      return call("record_replay", reply);
    }
    if (system.includes("You plan work for the agent that called you")) {
      if (last.role === "user") {
        const candidate = system.includes(ENTRY);
        record.planner.push({ system, text, candidate });
        const goal = /The goal, in the user's words: ([^\n]+)/.exec(text)?.[1] ?? "The request";
        if (/index code|which exchange|how many stocks/i.test(text)) return call("plan_propose", { goal, steps: [{ id: "answer", title: "Answer it", assignee: { kind: "self" }, deliverable: "The answer" }], rationale: "One step." });
        return call("plan_propose", plan(goal, candidate));
      }
      if (last.role === "toolResult") record.planner.at(-1)!.result = `${last.isError ? "ERROR " : ""}${text}`.slice(0, 400);
      return say("Plan handed in.");
    }
    if (last.role === "user" && text.includes("The plan's work has returned.")) {
      const handbacks = [...text.matchAll(/^Step [^\n]+, published original [^\n]+:\n([\s\S]*?)(?=\n\nStep |$)/gm)];
      return say(handbacks.at(-1)?.[1] ?? "No completed handback was supplied.");
    }
    const unit = /You are work unit (u\d+)/.exec(system)?.[1] ?? (system.includes("You complete one piece of work handed to you") ? "unit" : undefined);
    if (unit) {
      const first = messages.find((message) => message.role === "user") as { content: unknown } | undefined;
      const brief = typeof first?.content === "string" ? first.content : JSON.stringify(first?.content ?? "");
      if (brief.includes("Check the SSE 50 data")) return say(CHECK_ANSWER);
      return say(brief.includes("What the steps this work depends on delivered") ? GOOD_SCREEN : BAD_SCREEN);
    }
    return options.root(last, text) ?? say("Noted.");
  });
}

/** The Research Assistant: plans each request with the Planner, then starts the plan's steps. */
const planningRoot = (last: Message, text: string) => {
  if (last.role === "user" && REQUESTS.some((request) => text.includes(request))) return call("plan_make", { goal: text, request: `${text}. The data check and the screen each go to a general unit.` });
  if (last.role === "toolResult" && last.toolName === "plan_make" && !last.isError) {
    return calls(["work_start", { plan: "p1", step: "check", title: "Check the data", objective: "Check the SSE 50 data for the period: point-in-time constituents and gaps." }], ["work_start", { plan: "p1", step: "screen", title: "Run the screen", objective: "Run the factor over the SSE 50 for the period and list the top names." }]);
  }
  if (last.role === "user" && text.includes("wrong")) return say("Redone with each month's members: the screen now uses point-in-time membership.");
  // Each step is delivered by the plan's owner once its unit has handed back, citing that unit.
  const report = /\[Work unit (u\d+) "(Check the data|Run the screen)"/.exec(text);
  if (last.role === "user" && report) return call("plan_deliver", { plan: "p1", step: report[2] === "Check the data" ? "check" : "screen", status: "delivered", summary: report[2] === "Check the data" ? CHECK_ANSWER : text.includes(QUOTE) ? BAD_SCREEN : GOOD_SCREEN, evidence: [report[1]!] });
  if (last.role === "toolResult" && last.toolName === "plan_deliver") return say("Here is the screen: the top ten names by the factor over the period.");
  return undefined;
};

async function settle(studio: Studio, key: string) {
  const id = (await studio.conversations.conversation(key)).id;
  for (let tries = 0; tries < 400; tries++) {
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

/** Two requests the periodic check finds, a third whose feedback opens learning. */
async function requests(studio: Studio, texts: readonly string[], feedback: string) {
  const keys: string[] = [];
  for (const text of texts.slice(0, 2)) keys.push(await ask(studio, text));
  for (let round = 0; round < 8 && (await studio.curator.checkOnce()); round++);
  const third = await ask(studio, texts[2]!);
  await studio.curator.checkOnce();
  await ask(studio, feedback, third);
  keys.push(third);
  return keys;
}

async function settleStudies(studio: Studio) {
  for (let tries = 0; tries < 800; tries++) {
    const more = await studio.curator.checkOnce();
    const legs = Object.values((await studio.harness.snapshot(CuratorDoc, BG))?.legs ?? {});
    if (!more && legs.every((leg) => leg.settled !== undefined)) break;
    await delay(25);
  }
  return (await studio.harness.snapshot(CuratorDoc, BG))!;
}

const finish = (diagnosis: string | undefined, verdict: string) => call("study_finish", { summary: verdict, evidence: diagnosis ? [diagnosis] : [], report: { verdict, findings: [verdict], limitations: [], next_steps: [] } });

test("a plan whose step lacked what the step before delivered is learned in the Planner's Playbook, and the replay plans again", async () => {
  const record = kept();
  const fixture = await startEngine();
  const studio = await openStudio(
    fixture,
    models(record, {
      root: planningRoot,
      loss: (_text, open, feedback) => ({
        defects: [{ component: "proc", severity: "major", node: PLANNER, layer: "member", what: "The plan let the screen run without the data check's delivery.", mechanism: MECHANISM, quote: QUOTE, ...(open ? { ledger: open } : {}) }],
        evidence: feedback ? "answer" : "model",
        ...(feedback ? { redo: "fixed", task_specific: false } : {}),
        reasons: "The screen step does not depend on the check, so the screen used today's constituents.",
        focus: "Learn why the Planner's plans leave out what a step needs from the one before.",
        usage: [],
      }),
      study: ({ brief, messages, last, refs }) => {
        if (last.role === "user") {
          return call("learning_diagnose", { findings: [{ hypothesis: "The Planner made the screen step without depending on the data check, so its unit never received the check's point-in-time list.", owner: "asset", asset_ids: [playbookId(PLANNER)], status: "supported", intervention: "edit", predicts: { change: "The next work of this kind does what the change asks.", not_when: "Work of another kind." }, content: "practice", stage: "decomposition", layer: "member", node: PLANNER, component: "proc", support_refs: refs.slice(0, 2), quotes: [{ ref: refs[0]!, text: QUOTE }], explains: listed(brief), next_check: "The next check-then-screen plan makes the screen depend on the check." }], walked: walked(refs[0]!, { stage: "decomposition", node: PLANNER, note: "It made the screen step without depending on the data check." }) });
        }
        const diagnosis = json(results(messages, "learning_diagnose").find((message) => message.role === "toolResult" && !message.isError) ?? last).artifact_id as string | undefined;
        if (last.role === "toolResult" && last.toolName === "learning_diagnose" && !last.isError) return call("playbook_propose", { agent: PLANNER, edits: [{ op: "add", after: 0, text: ENTRY }], evidence_refs: refs.slice(0, 2), rationale: "In three requests the screen ran before and without the data check's delivery, because the plan did not make it depend on the check.", diagnosis_ref: diagnosis! });
        if (last.role === "toolResult" && (last.toolName === "playbook_propose" || last.toolName === "learning_diagnose")) return finish(diagnosis, last.isError ? "Nothing proposed." : "Plans make a step depend on the step whose delivery it uses.");
        return say("Done.") as ReturnType<typeof call>;
      },
    }),
    "planner-capture",
    { switches: { group_learning: "on" } },
  );
  try {
    const installed = ((await studio.engine.assetHistory(playbookId(PLANNER))).versions.find((version) => version.active)!.asset.content as { instructions: string }).instructions;
    const keys = await requests(studio, REQUESTS, FEEDBACK);
    let state = await settleStudies(studio);
    // The triggers, before this test reads the capture through the same judgement (which asks the evaluator once more).
    const triggers = record.losses.map((loss) => loss.trigger);

    // The capture of the first request: its plan, each step's decision and who made it, and the Planner's run with the
    // brief it read and its own Playbook as its instructions.
    const root = (await studio.harness.snapshot(TurnDoc, conversationId(keys[0]!)!, BG))!.root;
    const { record: capture } = await studio.curator.judge(conversationId(keys[0]!)!, keys[0]!, root, REQUESTS[0]!, "check");
    const captured = capture as unknown as { plans: { id: string; made_by: string; steps: { id: string; doer?: string; after?: string[]; delivered?: string }[] }[]; planner: { plan: string; input: string; process: string; execution: { instructions: string; extensions: string[] } }[] };
    record.steps.push({ step: "capture", detail: { plans: captured.plans, planner: captured.planner?.map((run) => ({ ...run, execution: { ...run.execution, instructions: run.execution.instructions.slice(0, 300) } })) } });
    assert.deepEqual(captured.plans.map((item) => [item.id, item.made_by]), [["p1", "the Planner"]]);
    assert.deepEqual(captured.plans[0]!.steps.map((step) => [step.id, step.doer, step.after]), [["check", "a general work unit", []], ["screen", "a general work unit", []]], "the capture explicitly preserves the actual absence of dependencies");
    assert.match(captured.plans[0]!.steps[0]!.delivered ?? "", /7 of today's 50 names joined/);
    assert.match(captured.plans[0]!.steps[1]!.delivered ?? "", /today's 50 SSE 50 constituents/);
    const sourceWork = readPlanExecution(capture as unknown as JsonObject, "p1");
    assert.ok("value" in sourceWork, "reason" in sourceWork ? sourceWork.reason : "the actual plan-to-unit start/revision relations form a source-backed recipe");
    assert.deepEqual(sourceWork.value.steps.map(item => [item.step.id, item.start.request.objective]), [["check", "Check the SSE 50 data for the period: point-in-time constituents and gaps."], ["screen", "Run the factor over the SSE 50 for the period and list the top names."]]);
    assert.equal(captured.planner.length, 1);
    assert.match(captured.planner[0]!.input, /The caller: Research Assistant/);
    assert.match(captured.planner[0]!.process, /plan_propose/);
    assert.equal(captured.planner[0]!.execution.instructions, installed, "the Planner's own Playbook, not the caller's");

    // The evaluator read the plan and who made it, and where a plan's defect goes; it named the Planner.
    assert.deepEqual(triggers, ["check", "check", "feedback"]);
    assert.match(record.losses[0]!.text, /"made_by":"the Planner"/);
    assert.match(record.losses[0]!.text, /"planner":\[/);
    record.steps.push({ step: "loss prompt on plans", detail: record.losses[0]!.system.split("\n").filter((line) => /plan/i.test(line)).join("\n") });
    assert.match(record.losses[0]!.system, /A defect in how the work was split or dispatched is at agent-planner when the Planner made that plan/);
    const signals = Object.values(state.signals ?? {});
    assert.ok(signals.length === 3 && signals.every((signal) => signal.node === PLANNER && signal.mechanism === signals[0]!.mechanism), "three requests, one mechanism at the Planner");
    const [study, leg] = Object.entries(state.legs ?? {})[0]!;
    const request = ((await studio.engine.brief(study)) as { request: { asset_ids: string[] } }).request;
    record.steps.push({ step: "study request", detail: { request, leg } });
    assert.ok(request.asset_ids.some((ref) => ref.startsWith(`${playbookId(PLANNER)}@`)), "the Planner's Playbook is bound");
    assert.equal(leg.outcome, "proposed");
    const attempt = state.mechanisms![signals[0]!.mechanism!]!.attempts.find(item => item.study === study)!;
    const point = attempt.points?.find(item => item.node === PLANNER);
    assert.ok(point, "the completed study's actual diagnostic point is written to its mechanism attempt");
    assert.equal(point!.record, "diagnosed");
    assert.equal(point!.intervention, "edit");
    assert.ok(point!.assets.includes(playbookId(PLANNER)));
    assert.equal(point!.diagnosis, (await studio.engine.studyDiagnosis(study))!.artifact_id);
    record.steps.push({ step: "actual settled intervention point", detail: point });
    const candidate = (await studio.engine.proposals("draft")).find((item) => item.asset_id === playbookId(PLANNER));
    assert.ok(candidate, "a Planner Playbook entry is proposed");
    assert.ok(String((candidate!.asset.content as { instructions: string }).instructions).startsWith(ENTRY));

    // The checks compare the actual downstream screen and parent delivery, preserving refused source boundaries.
    for (let round = 0; round < 12 && (await studio.checks.checkOnce()); round++);
    const checked = (await studio.engine.proposals("draft")).find((item) => item.id === candidate!.id) ?? (await studio.engine.proposals("draft")).find((item) => item.asset_id === playbookId(PLANNER));
    record.steps.push({ step: "review prompt", detail: record.reviews[0]?.prompt });
    record.steps.push({ step: "checked", detail: { standing: checked?.standing, reviews: checked?.reviews, replays: checked?.replays } });
    record.steps.push({ step: "planner runs", detail: record.planner.map((run) => ({ candidate: run.candidate, result: run.result, brief: run.text.slice(0, 200) })) });
    assert.ok(record.reviews.some((item) => item.system.includes("You check a learned change to an agent's Playbook")), "reviewed as a Playbook");
    const replays = checked?.replays ?? [];
    assert.ok(replays.length > 0, "replayed");
    assert.ok(replays.every((item) => item.status === "not_replayed" || /affected downstream Work ran/.test(String(item.scope))), JSON.stringify(replays.map((item) => [item.status, item.scope, item.reasons])));
    assert.ok(record.planner.some((run) => run.candidate) && record.planner.filter((run) => !run.candidate).length > 3, "it planned again with and without the candidate");
    const delivered = replays.find(item => item.status === "corrected");
    assert.ok(delivered, "the candidate's actual downstream delivery retains the check");
    assert.equal(delivered.after, GOOD_SCREEN);
    assert.equal(delivered.before, BAD_SCREEN);
    assert.equal(checked?.standing, "waiting");
  } finally {
    await write("planner-capture", record);
    await studio.close();
    if (process.env.PLANNER_CAPTURE_OUT && process.env.RAQS_KEEP_CAPTURE_WORKSPACES === "1") {
      const into = join(process.env.PLANNER_CAPTURE_OUT!, "planner-workspace-" + Date.now());
      if (existsSync(into)) throw new Error("Preserve the previous D6 workspace capture");
      execFileSync("cp", ["-c", "-R", fixture.root, into]);
      await writeFile(join(into, "d6-capture.json"), JSON.stringify({ scope: "Synthetic existing producer chain; no native evaluator score or learned adoption certified", originalFixture: fixture.root }, null, 2));
    }
    await fixture.close();
  }
});

test("an agent that planned what it should have answered gets its own Playbook changed, and a Planner candidate is refused", async () => {
  const record = kept();
  const LOOKUPS = ["What is the SSE 50's index code?", "Which exchange lists the SSE 50?", "How many stocks are in the SSE 50?"];
  const fixture = await startEngine();
  const studio = await openStudio(
    fixture,
    models(record, {
      root: (last, text) => {
        if (last.role === "user" && LOOKUPS.some((lookup) => text.includes(lookup))) return call("plan_make", { goal: text, request: `Plan how to answer: ${text}` });
        if (last.role === "toolResult" && last.toolName === "plan_make") return call("plan_deliver", { plan: "p1", step: "answer", status: "delivered", summary: "Answered from what is known of the index.", evidence: [] });
        if (last.role === "toolResult" && last.toolName === "plan_deliver") return say("The SSE 50 is index 000016 on the Shanghai Stock Exchange, with 50 stocks.");
        if (last.role === "user" && text.includes("wrong")) return say("000016.");
        return undefined;
      },
      loss: (_text, open, feedback) => ({
        defects: [{ component: "proc", severity: "major", node: "research-assistant", layer: "member", what: "It asked the Planner for a plan to answer a one-line lookup.", mechanism: "asked a one-line lookup, the Research Assistant asked the Planner for a plan instead of answering", quote: "Plan how to answer:", ...(open ? { ledger: open } : {}) }],
        evidence: feedback ? "answer" : "model",
        ...(feedback ? { redo: "fixed", task_specific: false } : {}),
        reasons: "A lookup needs no plan.",
        focus: "Learn when the Research Assistant plans work it should answer itself.",
        usage: [],
      }),
      study: ({ brief, messages, last, refs }) => {
        if (last.role === "user") {
          return call("learning_diagnose", { findings: [{ hypothesis: "The Research Assistant plans one-line lookups instead of answering them itself.", owner: "asset", asset_ids: [playbookId("research-assistant")], status: "supported", intervention: "edit", predicts: { change: "The next work of this kind does what the change asks.", not_when: "Work of another kind." }, content: "practice", stage: "decomposition", layer: "member", node: "research-assistant", component: "proc", support_refs: refs.slice(0, 2), quotes: [{ ref: refs[0]!, text: "Plan how to answer:" }], explains: listed(brief), next_check: "The next lookup is answered without a plan." }], walked: walked(refs[0]!, { stage: "decomposition", node: "research-assistant", note: "Asked a one-line lookup, it asked the Planner for a plan." }) });
        }
        const diagnosis = json(results(messages, "learning_diagnose").find((message) => message.role === "toolResult" && !message.isError) ?? last).artifact_id as string | undefined;
        if (last.role === "toolResult" && last.toolName === "learning_diagnose" && !last.isError) return call("playbook_propose", { agent: PLANNER, edits: [{ op: "add", after: 0, text: "Return no plan for a question one fact answers." }], evidence_refs: refs.slice(0, 2), rationale: "Lookups were planned.", diagnosis_ref: diagnosis! });
        if (last.role === "toolResult" && last.toolName === "playbook_propose" && results(messages, "playbook_propose").length === 1) {
          return call("playbook_propose", { agent: "research-assistant", edits: [{ op: "add", after: 0, text: "Answer a question one read or one fact answers yourself; ask the Planner only for work of several steps." }], evidence_refs: refs.slice(0, 2), rationale: "In three requests a one-line lookup went to the Planner instead of being answered.", diagnosis_ref: diagnosis! });
        }
        if (last.role === "toolResult" && last.toolName === "playbook_propose") return finish(diagnosis, "The Research Assistant answers lookups itself.");
        return say("Done.") as ReturnType<typeof call>;
      },
    }),
    "planner-negative",
    { switches: { group_learning: "on" } },
  );
  try {
    await requests(studio, LOOKUPS, "That is wrong: you made a plan for a lookup. Just answer it.");
    const state = await settleStudies(studio);
    const [study] = Object.keys(state.legs ?? {});
    const request = ((await studio.engine.brief(study!)) as { request: { asset_ids: string[]; new_asset_ids: string[] } }).request;
    const refused = record.calls.find((item) => item.tool === "playbook_propose" && item.error);
    record.steps.push({ step: "study request", detail: request });
    record.steps.push({ step: "refusal", detail: refused?.result });
    assert.match(refused?.result ?? "", /diagnosis_scope/, "the diagnosis places the cause in the Research Assistant's Playbook, not the Planner's");
    const drafts = await studio.engine.proposals("draft");
    record.steps.push({ step: "drafts", detail: drafts.map((item) => [item.asset_id, item.asset.content]) });
    assert.deepEqual(drafts.map((item) => item.asset_id), [playbookId("research-assistant")]);
  } finally {
    await write("planner-negative", record);
    await studio.close();
    if (process.env.PLANNER_CAPTURE_OUT && process.env.RAQS_KEEP_CAPTURE_WORKSPACES === "1") {
      const into = join(process.env.PLANNER_CAPTURE_OUT!, "planner-workspace-" + Date.now());
      if (existsSync(into)) throw new Error("Preserve the previous D6 workspace capture");
      execFileSync("cp", ["-c", "-R", fixture.root, into]);
      await writeFile(join(into, "d6-capture.json"), JSON.stringify({ scope: "Synthetic existing producer chain; no native evaluator score or learned adoption certified", originalFixture: fixture.root }, null, 2));
    }
    await fixture.close();
  }
});

test("a plan made with plan_set is captured with its request, and another request's plans are not", async () => {
  const record = kept();
  const fixture = await startEngine();
  const studio = await openStudio(
    fixture,
    models(record, {
      root: (last, text) => {
        if (last.role === "user" && text.includes("Plan it yourself")) return call("plan_set", { goal: "Check SSE 50 coverage", steps: [{ id: "read", title: "Read the coverage", assignee: { kind: "self" }, deliverable: "Coverage by year" }, { id: "summarize", title: "Summarize the coverage", assignee: { kind: "self" }, depends_on: ["read"], deliverable: "The coverage summary" }] });
        if (last.role === "user" && REQUESTS[0]!.includes(text)) return call("plan_make", { goal: text, request: text });
        if (last.role === "toolResult") return say(last.isError ? `Refused: ${text}` : "Planned.");
        return undefined;
      },
      loss: () => ({ defects: [], evidence: "model", went_well: true, reasons: "Fine.", focus: "", usage: [] }),
      study: () => say("Done.") as ReturnType<typeof call>,
    }),
    "planner-scope",
  );
  try {
    const { id } = await studio.conversations.create("Two plans");
    await ask(studio, "Plan it yourself: check SSE 50 coverage", id);
    const first = (await studio.harness.snapshot(TurnDoc, conversationId(id)!, BG))!.root;
    await ask(studio, REQUESTS[0]!.split(":")[0]!, id);
    const second = (await studio.harness.snapshot(TurnDoc, conversationId(id)!, BG))!.root;
    const plans = (await studio.harness.snapshot(PlanDoc, conversationId(id)!, BG))!;
    record.steps.push({ step: "plans", detail: plans });
    assert.deepEqual(plans.order, ["p1", "p2"]);
    const of = async (root: string) => (await studio.curator.judge(conversationId(id)!, id, root, "Two plans", "check")).record as unknown as { plans?: { id: string; made_by: string; steps: { id: string; after: string[] }[] }[]; planner?: { plan: string }[] };
    const one = await of(first);
    const two = await of(second);
    record.steps.push({ step: "captures", detail: { one: { plans: one.plans, planner: one.planner?.length }, two: { plans: two.plans, planner: two.planner?.map((run) => run.plan) } } });
    assert.deepEqual(one.plans?.map((item) => [item.id, item.made_by]), [["p1", "the agent itself"]], "the plan_set plan, alone, with its request");
    assert.deepEqual(one.plans![0]!.steps.map(step => [step.id, step.after]), [["read", []], ["summarize", ["read"]]], "capture keeps both actual empty and nonempty prerequisite edges");
    assert.equal(one.planner, undefined, "no Planner run in the first request");
    assert.deepEqual(two.plans?.map((item) => [item.id, item.made_by]), [["p2", "the Planner"]], "the second request holds only its own plan");
    assert.deepEqual(two.planner?.map((run) => run.plan), ["p2"]);
  } finally {
    await write("planner-scope", record);
    await studio.close();
    if (process.env.PLANNER_CAPTURE_OUT && process.env.RAQS_KEEP_CAPTURE_WORKSPACES === "1") {
      const into = join(process.env.PLANNER_CAPTURE_OUT!, "planner-workspace-" + Date.now());
      if (existsSync(into)) throw new Error("Preserve the previous D6 workspace capture");
      execFileSync("cp", ["-c", "-R", fixture.root, into]);
      await writeFile(join(into, "d6-capture.json"), JSON.stringify({ scope: "Synthetic existing producer chain; no native evaluator score or learned adoption certified", originalFixture: fixture.root }, null, 2));
    }
    await fixture.close();
  }
});
