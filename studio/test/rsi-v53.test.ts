// The rest of RSI v5.3 in the one RSI chain, read end to end with a scripted model (platform design §49.17–§49.19):
// - §49.17: a redo still wrong is run again with its original assets; runs that differ give the first divergence, which
//   reaches the study's brief; a study's diagnosis records its walk and is refused without it; two wordings of one
//   mechanism are tidied into one, whose signals then open one study.
// - §49.18: the Memory Maintainer widens an entry to a group where it does not hold; a member uses it and errs; the evaluation names
//   the Maintainer; the mechanism pools; the study proposes the entry's readers and a Maintainer Playbook entry, which is
//   reviewed and never replayed.
// - §49.19: praise keeps the work as a protection sample and opens nothing; taking back an adopted learned change keeps
//   the gates that passed it, and the next study of its mechanism reads them; every signal records its evaluator.
// Each step's real inputs and outputs are written to RSI_V53_OUT when it names a directory.

import assert from "node:assert/strict";
import { cpus } from "node:os";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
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
import type { Studio } from "../src/studio.ts";
import { recordLoss, call, openStudio, proposeBuild, say, scriptedModels, startEngine } from "./support.ts";

const PRICER = "agent-pricer";
const COSTS = "method-costs";
const MAINTAINER = "agent-memory-maintainer";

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
const finish = (evidence: string[], verdict: string) => call("study_finish", { summary: verdict, evidence, report: { verdict, findings: [verdict], limitations: [], next_steps: [] } });

type Kept = { feedback: string[]; losses: { text: string; system: string }[]; studies: { key: string; brief: string; calls: { tool: string; args?: JsonObject; error?: boolean; result?: string }[] }[]; reviews: { system: string; prompt: string }[]; judged: { prompt: string; has: string }[]; tidy: string[]; steps: { step: string; detail: unknown }[] };
const kept = (): Kept => ({ feedback: [], losses: [], studies: [], reviews: [], judged: [], tidy: [], steps: [] });
async function write(name: string, record: Kept) {
  const out = process.env.RSI_V53_OUT;
  if (out) await writeFile(join(out, `${name}.json`), JSON.stringify(record, null, 1));
}

type Study = (state: { brief: string; messages: readonly Message[]; last: Message; refs: string[] }) => ReturnType<typeof call>;

/** A scripted platform: the feedback check, the loss evaluator, the ledger tidy, learning studies, reviewers, replay and
 * shortfall judges, and the agent talked to, each recognized by what it is told. */
function models(record: Kept, options: { agent: (last: Message, text: string, messages: readonly Message[]) => ReturnType<typeof call>; loss: (text: string, open: string | undefined, feedback: boolean) => JsonObject; feedback?: (text: string) => string; study?: Study; tidy?: (text: string) => JsonObject; replay?: (prompt: string) => JsonObject }) {
  return scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (system.includes("Say whether the message is feedback")) {
      const said = options.feedback?.(text) ?? (/wrong/i.test(text) ? "correction" : "none");
      record.feedback.push(said);
      return call("record_feedback", { feedback: said });
    }
    if (system.includes("You evaluate the loss of one request")) {
      record.losses.push({ text, system });
      return recordLoss(options.loss(text, /- (m-[0-9a-f]{10}) \(/.exec(text)?.[1], !text.includes("Nobody gave feedback")));
    }
    if (system.includes("You tidy learning's ledger of mechanisms")) {
      record.tidy.push(text);
      return call("record_merges", options.tidy?.(text) ?? { merges: [] });
    }
    if (system.includes("You read one answer against one shortfall")) {
      const answer = text.slice(text.indexOf("The answer:"));
      const has = /stamp duty on sells/i.test(answer) ? "no" : "yes";
      record.judged.push({ prompt: text, has });
      return call("record_shortfall", { has });
    }
    if (system.includes("You judge two answers to the same task in two parts")) return call("record_replay", options.replay?.(text) ?? { first: "unclear", second: "unclear", worse: "unclear", reasons: "Not judged." });
    if (system.includes("You compare two answers to the same task, which went well before")) return call("record_protection", { worse: "neither", reasons: "Neither is worse." });
    if (system.includes("You run one learning study")) {
      const first = messages.find((message) => message.role === "user") as { content: unknown } | undefined;
      const brief = `${system}\n${first ? JSON.stringify(first.content) : ""}`;
      // A study is known by its system text and first input, less the messages that only load tools: those grow as it
      // A study begins where its conversation has no answer yet, and is known by its first input; a later request goes to
      // the latest study begun with it. Its system text grows as it loads tools (tool_loading=tiered, §63), so it is no key.
      const key = first ? JSON.stringify(first.content) : brief;
      if (last.role === "user" && !messages.some((message) => message.role === "assistant")) record.studies.push({ key, brief, calls: [] });
      const mine = record.studies.findLast((item) => item.key === key)!;
      if (last.role === "toolResult") mine.calls.push({ tool: last.toolName, error: Boolean(last.isError), result: text.slice(0, 1500) });
      const next = options.study?.({ brief, messages, last, refs: feedbackRefs(brief) }) ?? finish(feedbackRefs(brief).slice(0, 1), "Nothing proposed.");
      const called = next.content.find((part) => part.type === "toolCall") as { name: string; arguments: JsonObject } | undefined;
      if (called) mine.calls.push({ tool: called.name, args: called.arguments });
      return next;
    }
    if (/^\s*You check /.test(system) || system.includes("You check a learned") || system.includes("You check the quality of a learned candidate")) {
      record.reviews.push({ system, prompt: text });
      return call("record_review", { passed: true, findings: [{ aspect: "accuracy", verdict: "pass", reasons: "Read." }] });
    }
    return options.agent(last, text, messages);
  });
}

async function adopt(studio: Studio, assetId: string, asset: JsonObject) {
  const proposal = await proposeBuild(studio.engine, { build_id: `build-${assetId}`, asset_id: assetId, asset, record: { note: "operator installation for the test" }, rationale: "Seed for the test", parent_version: null });
  await studio.engine.decideProposal(proposal.proposal_id, await studio.engine.reviewProposal(proposal.proposal_id, { reviewer: "test operator", findings: [{ checked: "content" }], passed: true }), true);
}

/** The pricer, with the desk's cost skill mounted on it. */
async function seed(studio: Studio) {
  await adopt(studio, PRICER, { kind: "agent", name: "Trade Pricer", scope: "Prices trades", content: { role: { owns: ["Pricing trades"], notOwns: ["Choosing trades"] }, instructions: "Price the trades you are given, net of the costs that apply.", capabilities: ["research"], card: { summary: "Prices trades", tags: [] }, samples: ["Price these trades", "Net of costs"] } });
  await adopt(studio, COSTS, { kind: "skill", name: "A-share Costs", scope: "pricing A-share trades", content: { instructions: "Charge 2.5 bps commission per side, and stamp duty on sells at the rate in force on the trade date." } });
  const organization = await studio.engine.organization();
  await studio.engine.editOrganization({ nodes: { ...organization.tree.nodes, [PRICER]: { ...organization.tree.nodes[PRICER]!, mounts: [COSTS] } } }, organization.version, "The pricer reads the desk's costs");
}

async function settle(studio: Studio, key: string) {
  const id = (await studio.conversations.conversation(key)).id;
  for (let tries = 0; tries < 400; tries++) {
    await studio.harness.waitForIdle(BG);
    const units = Object.values((await studio.harness.snapshot(WorkDoc, id, BG))?.units ?? {});
    if (
      !studio.extensions.turnEnd.reading(id) &&
      units.every((unit) => ["done", "blocked", "failed", "stopped", "timed_out", "cancelled"].includes(unit.status))
    ) {
      break;
    }
    await delay(25);
  }
  await studio.harness.waitForIdle(BG);
}

async function ask(studio: Studio, text: string, key?: string) {
  const conversation = key ?? (await studio.conversations.create(text.slice(0, 40), { agent: PRICER })).id;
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

/** Two requests the periodic check finds, a third whose feedback is judged. */
async function requests(studio: Studio, texts: readonly string[], feedback: string) {
  for (const text of texts.slice(0, 2)) await ask(studio, text);
  for (let round = 0; round < 8 && (await studio.curator.checkOnce()); round++);
  const third = await ask(studio, texts[2]!);
  await studio.curator.checkOnce();
  await ask(studio, feedback, third);
}

const TASK = "Price these three A-share trades net of costs";
const WITHOUT = "Priced net of 2.5 bps commission per side.";
const WITH = "Priced net of 2.5 bps commission per side and stamp duty on sells.";

describe("rsi-v53", { concurrency: Math.min(5, Math.max(2, cpus().length)) }, () => {
test("an intermittent redo: the reruns' first divergence reaches the study's brief, and a diagnosis without its walk is refused", async () => {
  const record = kept();
  // The pricer's turns on the original task: the captured one, then the reruns, which differ in whether it reads the skill.
  let runs = 0;
  const fixture = await startEngine();
  const studio = await openStudio(
    fixture,
    models(record, {
      agent: (last, text) => {
        if (last.role === "user" && text.includes(TASK)) {
          runs += 1;
          return runs === 2 ? call("skill_read", { skill: COSTS }) : say(WITHOUT);
        }
        if (last.role === "toolResult" && last.toolName === "skill_read") return say(WITH);
        if (last.role === "user" && /wrong/i.test(text)) return say(`Redone: ${WITHOUT.toLowerCase()}`);
        return say("Noted.");
      },
      loss: (_text, open, feedback) => ({
        defects: [{ component: "hard", severity: "major", node: PRICER, layer: "member", what: "It left out stamp duty on sells, and the redo did too.", mechanism: "asked to price A-share trades net of costs, it charges commission only and leaves out stamp duty on sells", quote: WITHOUT, ...(open ? { ledger: open } : {}) }],
        evidence: feedback ? "answer" : "model",
        ...(feedback ? { redo: "still_wrong", task_specific: false } : {}),
        reasons: "Stamp duty on sells was left out twice.",
        focus: "Learn why the pricer leaves out stamp duty on sells.",
        usage: [],
      }),
      study: ({ brief, messages, last, refs }) => {
        const finding = { hypothesis: "The pricer prices without reading the desk's cost skill, which has stamp duty on sells.", owner: "asset", asset_ids: [playbookId(PRICER)], status: "supported", intervention: "edit", predicts: { change: "The next work of this kind does what the change asks.", not_when: "Work of another kind." }, content: "practice", stage: "member_execution", layer: "member", node: PRICER, component: "hard", support_refs: [refs[0]!], quotes: [{ ref: refs[0]!, text: WITHOUT }], explains: listed(brief), next_check: "Its next pricing reads the cost skill." };
        if (last.role === "user") return call("learning_diagnose", { findings: [finding] });
        if (last.role === "toolResult" && last.toolName === "learning_diagnose" && last.isError && results(messages, "learning_diagnose").length === 1) {
          return call("learning_diagnose", { findings: [finding], walked: [{ stage: "member_execution", node: PRICER, given: "right", made: "wrong", ref: refs[0]!, note: "Given the trades, it priced without reading the cost skill." }] });
        }
        return finish([diagnosisOf(messages) ?? refs[0]!], "The pricer's practice of reading the cost skill is the cause; nothing proposed in this test.");
      },
    }),
    "v53-divergence",
  );
  try {
    await seed(studio);
    const key = await ask(studio, TASK);
    await ask(studio, "That is wrong: you left out stamp duty on sells. Redo it.", key);
    const state = await settleStudies(studio);
    const signal = Object.values(state.signals ?? {})[0]!;
    record.steps.push({ step: "signal", detail: { redo: signal.redo, evidence: signal.evidence, reruns: signal.reruns, evaluator: signal.evaluator } });
    record.steps.push({ step: "shortfall judgements", detail: record.judged.map((item) => item.has) });
    assert.equal(runs, 4, "the captured turn and three reruns");
    assert.deepEqual(record.judged.map((item) => item.has), ["no", "yes", "yes"], "one rerun without the problem, two with it");
    assert.equal(signal.reruns?.reading, "intermittent");
    assert.match(signal.reruns?.note ?? "", /Where a run without the problem and one with it first part ways, the first candidate for the decisive step: call 1: the run without the problem made TOOL CALL skill_read [^;]*method-costs[^;]*; the run with it made no further tool call/);
    const study = record.studies[0]!;
    record.steps.push({ step: "brief", detail: study.brief.slice(study.brief.indexOf("Learn the mechanism"), study.brief.indexOf("Learn the mechanism") + 1500) });
    assert.match(study.brief, /the first candidate for the decisive step: call 1: the run without the problem made TOOL CALL skill_read/, "the divergence reaches the study's brief");
    const refused = study.calls.find((item) => item.tool === "learning_diagnose" && item.error);
    record.steps.push({ step: "walk refusal", detail: refused?.result });
    assert.match(refused?.result ?? "", /record the links you walked back from the outcome to the origin/i);
    assert.ok(study.calls.some((item) => item.tool === "learning_diagnose" && item.error === false), "with its walk, the diagnosis is kept");
    assert.match(signal.evaluator ?? "", /^faux\/faux-1@/, "the signal records its evaluator");
  } finally {
    await write("v53-divergence", record);
    await studio.close();
    if (process.env.RSI_V53_OUT && process.env.RAQS_KEEP_CAPTURE_WORKSPACES === "1") {
      const into = join(process.env.RSI_V53_OUT!, "rsi-workspace-" + Date.now());
      if (existsSync(into)) throw new Error("Preserve the previous D6 workspace capture");
      execFileSync("cp", ["-c", "-R", fixture.root, into]);
      await writeFile(join(into, "d6-capture.json"), JSON.stringify({ scope: "Synthetic existing producer chain; no native evaluator score or learned adoption certified", originalFixture: fixture.root }, null, 2));
    }
    await fixture.close();
  }
});

test("two wordings of one mechanism are tidied into one, and its signals open one study", async () => {
  const record = kept();
  const W1 = "asked to price trades net of costs, it charges commission only";
  const W2 = "it leaves stamp duty out of the costs it charges on sells";
  const MERGED = "asked to price A-share trades net of costs, it charges commission and leaves out stamp duty on sells";
  let evaluations = 0;
  const fixture = await startEngine();
  const studio = await openStudio(
    fixture,
    models(record, {
      agent: (last, text) => (last.role === "user" && /wrong/i.test(text) ? say(`Redone: ${WITH.toLowerCase()}`) : last.role === "user" ? say(WITHOUT) : say("Noted.")),
      loss: (_text, open, feedback) => {
        evaluations += 1;
        // The first two evaluations word the same mechanism differently and do not join; the third joins what it sees.
        const mechanism = evaluations === 1 ? W1 : W2;
        return { defects: [{ component: "hard", severity: "major", node: PRICER, layer: "member", what: "Stamp duty on sells was left out.", mechanism, quote: WITHOUT, ...(evaluations >= 3 && open ? { ledger: open } : {}) }], evidence: feedback ? "answer" : "model", ...(feedback ? { redo: "fixed", task_specific: false } : {}), reasons: "Stamp duty on sells was left out.", focus: "Learn why the pricer leaves out stamp duty on sells.", usage: [] };
      },
      tidy: (text) => ({ merges: [{ ids: [...text.matchAll(/- (m-[0-9a-f]{10}):/g)].map((match) => match[1]!), statement: MERGED }] }),
      study: ({ refs }) => finish(refs.slice(0, 1), "Read the tidied mechanism; nothing proposed in this test."),
    }),
    "v53-tidy",
  );
  try {
    await seed(studio);
    // Each curator pass and what it left, to read the order of evaluation, tidy and opening.
    const pass = async (label: string) => {
      const more = await studio.curator.checkOnce();
      const doc = await studio.harness.snapshot(CuratorDoc, BG);
      record.steps.push({ step: `pass ${label}`, detail: { more, tidied: doc?.tidied, check: doc?.check && { at: doc.check.at, queue: doc.check.queue.length }, mechanisms: Object.values(doc?.mechanisms ?? {}).map((item) => [item.id, item.state]), signals: Object.values(doc?.signals ?? {}).map((item) => [item.mechanism, item.leg ?? null]), legs: Object.entries(doc?.legs ?? {}).map(([id, leg]) => [id, leg.group, leg.settled ?? null]), evaluations: record.losses.length } });
      return more;
    };
    for (const text of [`${TASK}, set one`, `${TASK}, set two`]) await ask(studio, text);
    for (let round = 0; round < 8 && (await pass(`after two requests ${round}`)); round++);
    const third = await ask(studio, `${TASK}, set three`);
    await pass("after the third request");
    await ask(studio, "That is wrong: stamp duty on sells is missing. Redo it.", third);
    for (let round = 0; round < 40 && (await pass(`after feedback ${round}`)); round++) await delay(25);
    const state = await settleStudies(studio);
    const mechanisms = Object.values(state.mechanisms ?? {});
    record.steps.push({ step: "mechanisms", detail: mechanisms.map((item) => ({ id: item.id, state: item.state, statement: item.statement, merged_from: item.merged_from, merged_into: item.merged_into })) });
    record.steps.push({ step: "signals", detail: Object.values(state.signals ?? {}).map((item) => [item.mechanism, item.evaluator, item.leg]) });
    const merged = mechanisms.find((item) => item.merged_from);
    assert.ok(merged, "one mechanism made by the tidy");
    assert.equal(merged!.statement, MERGED);
    assert.equal(merged!.merged_from!.length, 2);
    assert.ok(mechanisms.filter((item) => item.state === "merged").every((item) => item.merged_into === merged!.id));
    assert.match(record.tidy[0] ?? "", new RegExp(W1.slice(0, 30)), "the tidy read both wordings");
    assert.ok(!record.losses[2]!.text.includes(W1) || record.losses[2]!.text.includes(merged!.id), "the third evaluation sees the merged mechanism, not the merged-away ones");
    const legs = Object.entries(state.legs ?? {});
    assert.equal(legs.length, 1, "one study");
    assert.equal(legs[0]![1].group, `m:${merged!.id}`);
    assert.ok(Object.values(state.signals ?? {}).every((item) => item.mechanism === merged!.id), "all three signals pool under it");
    assert.match(record.studies[0]?.brief ?? "", new RegExp(`Learn the mechanism \\\\?"${MERGED}`));
  } finally {
    await write("v53-tidy", record);
    await studio.close();
    if (process.env.RSI_V53_OUT && process.env.RAQS_KEEP_CAPTURE_WORKSPACES === "1") {
      const into = join(process.env.RSI_V53_OUT!, "rsi-workspace-" + Date.now());
      if (existsSync(into)) throw new Error("Preserve the previous D6 workspace capture");
      execFileSync("cp", ["-c", "-R", fixture.root, into]);
      await writeFile(join(into, "d6-capture.json"), JSON.stringify({ scope: "Synthetic existing producer chain; no native evaluator score or learned adoption certified", originalFixture: fixture.root }, null, 2));
    }
    await fixture.close();
  }
});

test("the Memory Maintainer widens an entry to a group where it does not hold: the evaluation names it, and its Playbook entry is reviewed, never replayed", async () => {
  const record = kept();
  const ENTRY_TEXT = "For Hong Kong stocks, stamp duty applies to both buys and sells";
  const ERRED = "Priced the A-share trades with stamp duty on buys and on sells.";
  let entry = "";
  let entryContent: JsonObject = {};
  const fixture = await startEngine();
  const studio = await openStudio(
    fixture,
    models(record, {
      agent: (last, text) => {
        if (last.role === "user" && /wrong/i.test(text)) return say("Redone without stamp duty on buys.");
        if (last.role === "user") return call("memory_read", { id: entry });
        if (last.role === "toolResult" && last.toolName === "memory_read") return say(ERRED);
        return say("Noted.");
      },
      loss: (text, open, feedback) => ({
        defects: [{ component: "hard", severity: "major", node: MAINTAINER, layer: "group", what: "An entry that holds for Hong Kong stocks reached A-share pricing, which charged stamp duty on buys.", mechanism: "it widens an entry that holds for one market to all research, so another market's work uses it", quote: ERRED, ...(open ? { ledger: open } : {}) }],
        evidence: feedback ? "answer" : "model",
        ...(feedback ? { redo: "fixed", task_specific: false } : {}),
        reasons: text.includes('"maintained"') ? "The Maintainer widened the Hong Kong entry to all research." : "The entry did not hold here.",
        focus: "Learn why an entry about one market reached another market's work.",
        usage: [],
      }),
      study: ({ brief, messages, last, refs }) => {
        const walked = [
          { stage: "synthesis", node: PRICER, given: "wrong", made: "wrong", ref: refs[0]!, note: "It answered with the costs it priced." },
          { stage: "member_execution", node: PRICER, given: "wrong", made: "wrong", ref: refs[0]!, note: "It applied the Hong Kong entry it was shown to A-share trades." },
          { stage: "member_execution", node: MAINTAINER, given: "right", made: "wrong", ref: refs[0]!, note: "It widened the Hong Kong entry to all research." },
        ];
        if (last.role === "user") {
          return call("learning_diagnose", {
            findings: [
              { hypothesis: "The Hong Kong stamp duty entry reaches all research, where it does not hold.", owner: "asset", asset_ids: [entry], status: "supported", intervention: "edit", predicts: { change: "The next work of this kind does what the change asks.", not_when: "Work of another kind." }, content: "access", stage: "member_execution", layer: "group", node: MAINTAINER, component: "hard", support_refs: refs.slice(0, 2), quotes: [{ ref: refs[0]!, text: ERRED }], explains: listed(brief), next_check: "A-share pricing no longer reads the Hong Kong entry." },
              { hypothesis: "The Maintainer widens an entry about one market to every reader.", owner: "asset", asset_ids: [playbookId(MAINTAINER)], status: "supported", intervention: "edit", predicts: { change: "The next work of this kind does what the change asks.", not_when: "Work of another kind." }, content: "practice", stage: "member_execution", layer: "member", node: MAINTAINER, component: "hard", support_refs: refs.slice(0, 2), quotes: [{ ref: refs[0]!, text: ERRED }], next_check: "Its next widening keeps market-specific entries with that market." },
            ],
            walked,
          });
        }
        const diagnosis = diagnosisOf(messages);
        const done = (name: string) => results(messages, name).some((message) => message.role === "toolResult" && !message.isError);
        if (last.role === "toolResult" && last.toolName === "learning_diagnose" && !last.isError) return call("assets_propose", { asset_id: entry, asset: { kind: "memory_entry", name: "Hong Kong stamp duty", scope: "pricing Hong Kong stocks", content: { ...entryContent, reader: { scope: "agent", owner: "agent-hk" } } }, evidence_refs: refs.slice(0, 2), rationale: "The entry holds for Hong Kong stocks; A-share pricing read it after it was widened.", diagnosis_ref: diagnosis! });
        if (last.role === "toolResult" && last.toolName === "assets_propose" && !done("playbook_propose")) return call("playbook_propose", { agent: MAINTAINER, edits: [{ op: "add", after: 0, text: "Widen an entry only to readers whose work it holds for: an entry about one market stays with that market's agents." }], evidence_refs: refs.slice(0, 2), rationale: "A Hong Kong entry was widened to all research and A-share pricing used it.", diagnosis_ref: diagnosis! });
        return finish([diagnosis ?? refs[0]!], "The Hong Kong entry goes back to its readers, and the Maintainer keeps market entries with that market.");
      },
      replay: (prompt) => ({ first: "unclear", second: "unclear", worse: "unclear", reasons: `Not judged: ${prompt.length} characters.` }),
    }),
    "v53-maintainer",
    { switches: { group_learning: "on" } },
  );
  try {
    await seed(studio);
    await adopt(studio, "agent-hk", { kind: "agent", name: "HK Pricer", scope: "Prices Hong Kong trades", content: { role: { owns: ["Pricing Hong Kong trades"], notOwns: ["A-share trades"] }, instructions: "Price the Hong Kong trades you are given.", capabilities: ["research"], card: { summary: "Prices Hong Kong trades", tags: [] }, samples: ["Price HK trades", "HK costs"] } });
    await adopt(studio, "agent-desk", { kind: "agent", name: "Trading Desk Lead", scope: "Leads the pricing desk", content: { role: { owns: ["Pricing on the desk"], notOwns: ["Research"] }, instructions: "Hand pricing to the pricer for that market.", capabilities: ["delegate", "research"], card: { summary: "Leads the pricing desk", tags: [] }, samples: ["Price a basket", "Desk costs"] } });
    // Both pricers report to the desk lead: the group the Maintainer widens to.
    const organization = await studio.engine.organization();
    await studio.engine.editOrganization({ nodes: { ...organization.tree.nodes, "agent-hk": { ...organization.tree.nodes["agent-hk"]!, parent: "agent-desk" }, [PRICER]: { ...organization.tree.nodes[PRICER]!, parent: "agent-desk" } } }, organization.version, "The pricers report to the desk");
    const saved = await studio.engine.saveMemory({ scope: "agent", owner: "agent-hk", kind: "fact", text: ENTRY_TEXT, source: { conversation: "test" } });
    entry = String(saved.id);
    const held = await studio.engine.saveMemory({ scope: "agent", owner: PRICER, kind: "fact", text: "Stamp duty is charged by the exchange's rules on the trade date", source: { conversation: "test" } });
    // The Maintainer's decision this test is about: the Hong Kong entry widened to the whole desk.
    await studio.engine.memoryRescope(entry, "subtree", "agent-desk", "Both desk pricers hold stamp duty rules", [entry, String(held.id)]);
    entryContent = ((await studio.engine.assetHistory(entry)).versions.find((version) => version.active)!.asset.content ?? {}) as JsonObject;
    await requests(studio, [`${TASK}, set one`, `${TASK}, set two`, `${TASK}, set three`], "That is wrong: A-share buys pay no stamp duty. Redo it.");
    const state = await settleStudies(studio);
    record.steps.push({ step: "evaluation input", detail: record.losses[0]?.text.slice(record.losses[0].text.indexOf('"maintained"'), record.losses[0].text.indexOf('"maintained"') + 600) });
    assert.match(record.losses[0]?.text ?? "", /"maintained":\[\{"by":"the Memory Maintainer","kind":"widen"[^\]]*Both desk pricers hold stamp duty rules/, "the evaluation reads the Maintainer's change behind the entry");
    assert.match(record.losses[0]?.system ?? "", /agent-memory-maintainer/, "and the loss prompt says where such a defect goes");
    const signals = Object.values(state.signals ?? {});
    record.steps.push({ step: "signals", detail: signals.map((item) => [item.node, item.layer, item.mechanism, item.evaluator]) });
    assert.ok(signals.length === 3 && signals.every((item) => item.node === MAINTAINER && item.mechanism === signals[0]!.mechanism));
    const [study] = Object.keys(state.legs ?? {});
    const request = ((await studio.engine.brief(study!)) as { request: { asset_ids: string[] } }).request;
    record.steps.push({ step: "study request", detail: request.asset_ids });
    assert.ok(request.asset_ids.some((ref) => ref.startsWith(`${playbookId(MAINTAINER)}@`)), "the Maintainer's Playbook is bound");
    record.steps.push({ step: "study calls", detail: record.studies[0]?.calls });
    for (let round = 0; round < 12 && (await studio.checks.checkOnce()); round++);
    const drafts = await studio.engine.proposals("draft");
    const playbook = drafts.find((item) => item.asset_id === playbookId(MAINTAINER));
    const readers = drafts.find((item) => item.asset_id === entry);
    record.steps.push({ step: "drafts", detail: drafts.map((item) => ({ asset: item.asset_id, standing: item.standing, reviews: item.reviews.map((review) => [review.reviewer, review.passed]), replays: (item.replays ?? []).map((replay) => [replay.role, replay.status, replay.reasons]) })) });
    // The entry was the user's own words (saveMemory keeps where it was said): read whether learning can give it back its
    // readers, as §49.18's table says, and go on to the Maintainer's Playbook either way.
    const gaps: string[] = [];
    if (!readers) gaps.push(`The entry's narrower readers could not be proposed: ${record.studies[0]?.calls.find((item) => item.tool === "assets_propose" && item.error)?.result ?? "no refusal recorded"}`);
    else assert.deepEqual((readers.asset.content as { reader: unknown }).reader, { scope: "agent", owner: "agent-hk" });
    record.steps.push({ step: "gaps", detail: gaps });
    assert.ok(playbook, "a Maintainer Playbook entry");
    assert.ok(record.reviews.some((item) => item.prompt.includes(playbookId(MAINTAINER))), "the Playbook entry is reviewed");
    assert.deepEqual(playbook!.replays ?? [], [], "never replayed");
    assert.ok(!playbook!.reviews.some((review) => review.reviewer === "replay judge"), "no replay judge");
    assert.equal(playbook!.standing, "waiting");
    assert.deepEqual(gaps, [], gaps.join("\n"));
  } finally {
    await write("v53-maintainer", record);
    await studio.close();
    if (process.env.RSI_V53_OUT && process.env.RAQS_KEEP_CAPTURE_WORKSPACES === "1") {
      const into = join(process.env.RSI_V53_OUT!, "rsi-workspace-" + Date.now());
      if (existsSync(into)) throw new Error("Preserve the previous D6 workspace capture");
      execFileSync("cp", ["-c", "-R", fixture.root, into]);
      await writeFile(join(into, "d6-capture.json"), JSON.stringify({ scope: "Synthetic existing producer chain; no native evaluator score or learned adoption certified", originalFixture: fixture.root }, null, 2));
    }
    await fixture.close();
  }
});

test("praise keeps the request as a protection sample and opens nothing", async () => {
  const record = kept();
  const fixture = await startEngine();
  const studio = await openStudio(
    fixture,
    models(record, {
      agent: (last) => (last.role === "user" ? say(WITH) : say("Noted.")),
      feedback: (text) => (/exactly what I needed/i.test(text) ? "praise" : "none"),
      loss: () => ({ defects: [], evidence: "answer", went_well: true, reasons: "The user praised it and nothing is wrong.", focus: "", usage: [] }),
    }),
    "v53-praise",
  );
  try {
    await seed(studio);
    const key = await ask(studio, TASK);
    await ask(studio, "That is exactly what I needed, thank you: the stamp duty is right this time.", key);
    const state = await settleStudies(studio);
    record.steps.push({ step: "curator", detail: { feedback: record.feedback, samples: state.samples, signals: state.signals, legs: state.legs, judged: Object.values(state.judged ?? {}).map((item) => [item.trigger, item.feedback, item.learn]) } });
    assert.ok(record.feedback.includes("praise"));
    assert.match(record.losses.at(-1)?.text ?? "", /The user praised the answer of the request before it/);
    assert.equal(Object.keys(state.samples ?? {}).length, 1, "the praised request is a protection sample");
    assert.deepEqual([Object.keys(state.signals ?? {}).length, Object.keys(state.legs ?? {}).length], [0, 0], "it opens nothing");
  } finally {
    await write("v53-praise", record);
    await studio.close();
    if (process.env.RSI_V53_OUT && process.env.RAQS_KEEP_CAPTURE_WORKSPACES === "1") {
      const into = join(process.env.RSI_V53_OUT!, "rsi-workspace-" + Date.now());
      if (existsSync(into)) throw new Error("Preserve the previous D6 workspace capture");
      execFileSync("cp", ["-c", "-R", fixture.root, into]);
      await writeFile(join(into, "d6-capture.json"), JSON.stringify({ scope: "Synthetic existing producer chain; no native evaluator score or learned adoption certified", originalFixture: fixture.root }, null, 2));
    }
    await fixture.close();
  }
});

test("a learned change taken back keeps the gates that passed it, and the next study of its mechanism reads them", async () => {
  const record = kept();
  const ENTRY = "Before pricing, read the desk's cost skill and charge every cost it lists.";
  let phase = 1;
  const fixture = await startEngine();
  const studio = await openStudio(
    fixture,
    models(record, {
      // With the learned entry in its Playbook the pricer reads the skill; without it, it prices from commission alone.
      agent: (last, text, messages) => {
        const learned = systemText(messages).includes(ENTRY);
        if (last.role === "user" && /wrong/i.test(text)) return say(`Redone: ${WITH.toLowerCase()}`);
        if (last.role === "user") return learned ? call("skill_read", { skill: COSTS }) : say(WITHOUT);
        if (last.role === "toolResult" && last.toolName === "skill_read") return say(WITH);
        return say("Noted.");
      },
      loss: (_text, open, feedback) => ({
        defects: [{ component: "hard", severity: "major", node: PRICER, layer: "member", what: "Stamp duty on sells was left out.", mechanism: "asked to price A-share trades net of costs, it charges commission only and leaves out stamp duty on sells", quote: WITHOUT, ...(open ? { ledger: open } : {}) }],
        evidence: feedback ? "answer" : "model",
        ...(feedback ? { redo: "fixed", task_specific: false } : {}),
        reasons: "Stamp duty on sells was left out.",
        focus: "Learn why the pricer leaves out stamp duty on sells.",
        usage: [],
      }),
      replay: (prompt) => {
        const one = prompt.slice(prompt.indexOf("Answer 1:"), prompt.indexOf("Answer 2:"));
        const fixed1 = /stamp duty on sells/i.test(one);
        return { first: fixed1 ? "no" : "yes", second: fixed1 ? "yes" : "no", worse: fixed1 ? "second" : "first", reasons: "The answer with stamp duty on sells does not repeat the shortfall." };
      },
      study: ({ brief, messages, last, refs }) => {
        if (phase === 2) return finish(refs.slice(0, 1), "Read the fate of the change taken back; nothing proposed in this test.");
        if (last.role === "user") {
          return call("learning_diagnose", {
            findings: [{ hypothesis: "The pricer prices without reading the cost skill that lists stamp duty on sells.", owner: "asset", asset_ids: [playbookId(PRICER)], status: "supported", intervention: "edit", predicts: { change: "The next work of this kind does what the change asks.", not_when: "Work of another kind." }, content: "practice", stage: "member_execution", layer: "member", node: PRICER, component: "hard", support_refs: refs.slice(0, 2), quotes: [{ ref: refs[0]!, text: WITHOUT }], explains: listed(brief), next_check: "Its next pricing reads the cost skill." }],
            walked: [{ stage: "member_execution", node: PRICER, given: "right", made: "wrong", ref: refs[0]!, note: "Given the trades, it priced without reading the cost skill." }],
          });
        }
        const diagnosis = diagnosisOf(messages);
        if (last.role === "toolResult" && last.toolName === "learning_diagnose" && !last.isError) return call("playbook_propose", { agent: PRICER, edits: [{ op: "add", after: 0, text: ENTRY }], evidence_refs: refs.slice(0, 2), rationale: "In three requests the pricer left out stamp duty on sells, which the cost skill lists.", diagnosis_ref: diagnosis! });
        return finish([diagnosis ?? refs[0]!], "The pricer reads the cost skill before pricing.");
      },
    }),
    "v53-takeback",
  );
  try {
    await seed(studio);
    await requests(studio, [`${TASK}, set one`, `${TASK}, set two`, `${TASK}, set three`], "That is wrong: stamp duty on sells is missing. Redo it.");
    await settleStudies(studio);
    for (let round = 0; round < 12 && (await studio.checks.checkOnce()); round++);
    const candidate = (await studio.engine.proposals("draft")).find((item) => item.asset_id === playbookId(PRICER))!;
    record.steps.push({ step: "checked", detail: { standing: candidate.standing, reviews: candidate.reviews.map((review) => [review.reviewer, review.passed, JSON.stringify(review.findings).slice(0, 300)]), replays: (candidate.replays ?? []).map((replay) => [replay.role, replay.status]) } });
    await studio.engine.decideProposal(candidate.id, candidate.reviews.at(-1)!.artifact_id, true);
    await studio.engine.takeBack(candidate.id, "It made every pricing turn read the whole skill, even for one trade.");
    const taken = (await studio.engine.proposals("adopted")).find((item) => item.id === candidate.id)!;
    record.steps.push({ step: "taken back", detail: taken.taken_back });
    assert.ok(taken.taken_back?.gates, "the gates are kept");
    assert.ok(taken.taken_back!.gates!.reviews.some((review) => review.reviewer.startsWith("independent reviewer") && review.passed));
    assert.ok(taken.taken_back!.gates!.replays.length > 0, "with the replays that ran");

    // New evidence of the same mechanism opens its next study, which reads why the last change did not hold.
    phase = 2;
    // The periodic check runs once a day, so these are judged through the user's feedback, one request after another.
    for (const set of ["four", "five", "six"]) {
      const key = await ask(studio, `${TASK}, set ${set}`);
      await studio.curator.checkOnce();
      await ask(studio, "That is wrong again: stamp duty on sells is missing. Redo it.", key);
      for (let round = 0; round < 4 && (await studio.curator.checkOnce()); round++);
    }
    const state = await settleStudies(studio);
    const next = record.studies.at(-1)!;
    const fate = /Earlier studies of this mechanism proposed changes: [^\n]*/.exec(next.brief.replace(/\\n/g, "\n"))?.[0] ?? "";
    record.steps.push({ step: "next brief", detail: fate });
    record.steps.push({ step: "signals", detail: Object.values(state.signals ?? {}).map((item) => [item.mechanism, item.evaluator]) });
    assert.equal(record.studies.length, 2, "a second study of the mechanism");
    assert.match(fate, /was adopted, then taken back: It made every pricing turn read the whole skill, even for one trade\. \(independent reviewer [^)]*passed it[^)]*replay: [^)]*\)/);
    assert.ok(Object.values(state.signals ?? {}).every((item) => /^faux\/faux-1@/.test(item.evaluator ?? "")), "every signal records its evaluator");
  } finally {
    await write("v53-takeback", record);
    await studio.close();
    if (process.env.RSI_V53_OUT && process.env.RAQS_KEEP_CAPTURE_WORKSPACES === "1") {
      const into = join(process.env.RSI_V53_OUT!, "rsi-workspace-" + Date.now());
      if (existsSync(into)) throw new Error("Preserve the previous D6 workspace capture");
      execFileSync("cp", ["-c", "-R", fixture.root, into]);
      await writeFile(join(into, "d6-capture.json"), JSON.stringify({ scope: "Synthetic existing producer chain; no native evaluator score or learned adoption certified", originalFixture: fixture.root }, null, 2));
    }
    await fixture.close();
  }
});
});
