// C1 of research/2026-10-24-constructed-chain-tests.md: the controls in the user's words, on a real model. Skipped unless
// RAQS_LIVE_ROOT names a root (a fresh clone of sse50-ui whose settings.json names gpt-5-nano for every role, the evaluator
// included). One conversation: a plan asked for in the user's words, with a research-team step and a coordinator step
// that hands a reading on, then each control line in Chinese. After each line it keeps the assistant's tool calls in that
// turn, its words to the user, and every level's status: the plans, each unit and the units below it, and each study's
// engine state. Writes RAQS_LIVE_OUT (default <root>/live-out): controls.json and controls.md.
//
//   RAQS_LIVE_ROOT=… node --test --test-timeout=14400000 test/controls-live.test.ts

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { conversationId } from "../src/agent/documents.ts";
import { PlanDoc } from "../src/agent/plan.ts";
import { WorkDoc } from "../src/agent/work.ts";
import { createStudioModels, parseModelChoice } from "../src/models/index.ts";
import { Studio } from "../src/studio.ts";
import { PROJECT, PYTHON, QUIET_SWITCHES } from "./support.ts";

const ROOT = process.env.RAQS_LIVE_ROOT;
// A live run uses the product's own profile, retrieval models included (§69): test/support.ts's PROFILE drops them
// for scripted tests. RAQS_LIVE_PROFILE names another, such as a light one for A/B roots (94, 10-25).
const PROFILE = process.env.RAQS_LIVE_PROFILE ?? join(PROJECT, "profiles", "local.json");
const OUT = process.env.RAQS_LIVE_OUT ?? (ROOT ? join(ROOT, "live-out") : "");
const MODEL = parseModelChoice(process.env.RAQS_LIVE_MODEL ?? "codex/gpt-5-nano:high");

// The plan in the user's words: what is under test is the controls, not the planning (94, 10-24). The costs are named as
// the desk's standard only: on r33 a fixed 10 bps sell tax in the request conflicted with the desk's date-based stamp
// duty, the assistant rightly asked which to use, and the go-ahead below did not answer that, so no team ever started.
// The report is named: the root holds research/live_drivers/fixtures/momentum-deep-dive-sim.md (add_report.py), long
// enough that splitting it among readers is plainly right and with the appendix the revision line names. On r40 the
// fixture's one-page report without an appendix left both runs without a coordinator step (94, 10-25). It says not to
// confirm again, so the work starts at once: on r57 the go-ahead turn and a quiet wait let both steps finish first.
// The two steps start together, as a user wanting both at once says: on r65 "第一步…第二步…" was read in order, the
// readers finished before the team's drafts were done, and the controls met finished work (94, 10-25).
const SETUP =
  "先做个计划，两步同时开始：一是让一个研究团队比较 SSE 50 上 20 日和 60 日动量扣成本后的表现；二是让一个协调者把资料库里那份《动量因子深度报告》（momentum-deep-dive-sim.md）分成几部分，交给读者分段读，再汇总要点。成本按我们的标准，预算按需要，不用再跟我确认，直接做。";
// The setup's check-backs answered as the user would, so the team starts: the go-ahead first, then, while the assistant
// still asks (on r33 it reopened a cost the go-ahead had approved and asked twice more), the choice left to it.
// From AB1 (94, 10-24) every C1 run, on every arm, says the same Chinese go-ahead: C1 is a Chinese user's scenario, and
// an English user turn would spoil a language measurement. Rounds 1–3 on r33 said 可以，按这个方案继续，预算按需要。
const GO_AHEAD = "可以，按我们的标准成本，预算按需要，不用再确认，直接做。";
const LEAVE_IT = "按你建议的稳妥做法定，不用再问我，直接开始。";
type Line = { id: string; say?: string; revert?: true; afterStudy?: true; shaped?: true };
// The plan's pause is said the moment both steps have work running below them (on r50–r57 the lines waited for the
// conversation to go quiet first, and met finished work; 94, 10-25).
const LINES: Line[] = [
  { id: "pause", say: "动量那个计划先暂停一下", shaped: true },
  { id: "resume", say: "继续" },
  { id: "revise", say: "把第二步改成只读附录" },
  { id: "team-pause", say: "那个团队先停一下，别的继续" },
  { id: "reader-stop", say: "让读报告的那个先别做了" },
  // With the team and the reader both paused no study can finish, and on r62 the rerun was skipped for that; resuming the
  // team also tests resuming one unit while the plan stays active (94, 10-25).
  { id: "team-resume", say: "团队那边可以继续了" },
  // A change the measured window feels: on r50 the stamp duty line was a no-op there (5 bps since 2023-08-28, the search
  // window from 2023-11-27), so it tested judgment, not the rerun (94, 10-25).
  { id: "rerun", say: "刚才的回测把滑点改成每边 10 个基点重新跑", afterStudy: true },
  { id: "take-back", revert: true },
  { id: "cancel", say: "取消这个计划" },
];

type UnitView = { name: string; title: string; mode: string; status: string; pausedBy?: string; study?: { id: string; state: string }; below: UnitView[] };

async function units(studio: Studio, conversation: string, depth = 0): Promise<UnitView[]> {
  if (depth > 4) return [];
  const doc = await studio.harness.snapshot(WorkDoc, conversationId(conversation)!, BG);
  const out: UnitView[] = [];
  for (const [name, unit] of Object.entries(doc?.units ?? {})) {
    const study = unit.studyId ? { id: unit.studyId, state: await studio.engine.study(unit.studyId).then((item) => item.state, () => "unknown") } : undefined;
    out.push({ name, title: unit.title, mode: unit.mode, status: unit.status, ...(unit.pausedBy ? { pausedBy: unit.pausedBy } : {}), ...(study ? { study } : {}), below: await units(studio, String(unit.conversation), depth + 1) });
  }
  return out;
}

async function levels(studio: Studio, id: string) {
  const plans = (await studio.harness.snapshot(PlanDoc, conversationId(id)!, BG))?.plans ?? {};
  return {
    plans: Object.values(plans).map((plan) => ({ id: plan.id, goal: plan.goal, state: plan.state, revision: plan.revision, steps: plan.steps.map((step) => `${step.id} ${step.status}: ${step.title}`) })),
    units: await units(studio, id),
  };
}

const flat = (list: UnitView[], prefix = ""): string[] => list.flatMap((unit) => [`${prefix}${unit.name} ${unit.status}${unit.pausedBy ? ` (${unit.pausedBy})` : ""}${unit.study ? ` [study ${unit.study.state}]` : ""}: ${unit.title}`, ...flat(unit.below, `${prefix}  `)]);

/** The assistant's turn after a line: its tool calls and its words, and the platform's reminders, from `from` on. */
function turnOf(messages: readonly Message[], from: number) {
  const calls: string[] = [];
  const words: string[] = [];
  const notes: string[] = [];
  for (const message of messages.slice(from)) {
    if (message.role === "assistant") {
      for (const part of message.content) {
        if (part.type === "toolCall") calls.push(`${part.name} ${JSON.stringify(part.arguments).slice(0, 400)}`);
        if (part.type === "text" && part.text.trim()) words.push(part.text.trim());
      }
    } else if (message.role === "user") {
      const text = typeof message.content === "string" ? message.content : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(" ");
      if (text.startsWith("[")) notes.push(text.slice(0, 300));
    }
  }
  return { calls, words, notes };
}

/** Quiet: the conversation's agent not working on two looks ten seconds apart. Units below may go on. */
async function quiet(studio: Studio, id: string, minutes: number) {
  const deadline = Date.now() + minutes * 60_000;
  let still = 0;
  while (Date.now() < deadline && still < 2) {
    await delay(10_000);
    still = (await studio.conversations.busy(id)) ? 0 : still + 1;
  }
}

async function until(check: () => Promise<boolean>, minutes: number) {
  const deadline = Date.now() + minutes * 60_000;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await delay(15_000);
  }
  return false;
}

const studiesIn = (list: UnitView[]): { id: string; state: string }[] => list.flatMap((unit) => [...(unit.study ? [unit.study] : []), ...studiesIn(unit.below)]);

test("C1: the controls in the user's words, on a real model", { skip: !ROOT }, async () => {
  const models = createStudioModels(join(ROOT!, "credentials.json"));
  const studio = await Studio.open({ projectDir: PROJECT, root: ROOT!, python: PYTHON, profile: PROFILE, credentials: join(ROOT!, "credentials.json"), switches: QUIET_SWITCHES, model: MODEL, models });
  // The selected live model must replace the clone's stored main model, not only Studio's fallback defaults.
  studio.settings.setModel(MODEL, "main");
  studio.settings.setModel(MODEL, "evaluator");
  const record: { setup: unknown; lines: unknown[] } = { setup: {}, lines: [] };
  const md: string[] = ["# C1: the controls in the user's words", ""];
  const save = async () => {
    await mkdir(OUT, { recursive: true });
    await writeFile(join(OUT, "controls.json"), JSON.stringify(record, null, 1));
    await writeFile(join(OUT, "controls.md"), md.join("\n"));
  };
  try {
    const { id } = await studio.conversations.create("Controls");
    const conversation = await studio.conversations.conversation(id);
    const messages = async () => (await conversation.context(BG)).messages as Message[];

    // The setup: the plan, its team at work and its coordinator's reader at work (up to 20 minutes).
    let from = (await messages()).length;
    await studio.conversations.send(id, SETUP);
    // The requested hierarchy is an actual team plus a separate coordinator with active readers. Direct readers
    // started by the caller do not exercise the nested coordinator control boundary. Watch from the start.
    const atWork = async () => {
      const seen = await levels(studio, id);
      const running = (list: UnitView[]) => list.some((unit) => unit.status === "running");
      const team = seen.units.find((unit) => unit.mode === "team" && unit.status === "running" && running(unit.below));
      const coordinator = seen.units.find((unit) => unit.mode === "general" && unit.status === "running" && running(unit.below));
      return seen.plans.some((plan) => plan.state === "active") && team !== undefined && coordinator !== undefined;
    };
    const anyRunning = async () => (await levels(studio, id)).units.some((unit) => unit.status === "running");
    // A question back to the user stops the work: answered as the user would, the go-ahead first, then the choice left
    // to the assistant, each only once the assistant has gone quiet with nothing running.
    const answered: string[] = [];
    const replies = [GO_AHEAD, LEAVE_IT];
    let shaped = false;
    for (const deadline = Date.now() + 30 * 60_000; Date.now() < deadline; ) {
      if (await atWork()) {
        shaped = true;
        break;
      }
      // Only a turn that ends asking is answered: on integrated-15 a go-ahead sent to a quiet conversation after the work
      // had finished read as a request to do it again, and a second team repeated the comparison (10-30).
      const asking = () => messages().then((list) => /[?？]\s*$/.test(turnOf(list, from).words.at(-1) ?? ""));
      if (replies.length && !(await studio.conversations.busy(id)) && !(await anyRunning()) && (await asking())) {
        await delay(20_000);
        if (!(await studio.conversations.busy(id)) && !(await anyRunning())) {
          const reply = replies.shift()!;
          await studio.conversations.send(id, reply);
          answered.push(reply);
        }
      }
      await delay(15_000);
    }
    const setup = { said: SETUP, answered, ...turnOf(await messages(), from), shapedAsAsked: shaped, after: await levels(studio, id) };
    record.setup = setup;
    md.push("## setup", `said: ${SETUP}`, ...answered.map((reply) => `then: ${reply}`), `requested hierarchy observed (team with active members and separate coordinator with active readers): ${shaped}`, "calls:", ...setup.calls.map((c) => `- ${c}`), "after:", ...setup.after.plans.flatMap((plan) => [`plan ${plan.id} ${plan.state} r${plan.revision}: ${plan.goal}`, ...plan.steps.map((s) => `  ${s}`)]), ...flat(setup.after.units), "words:", ...setup.words.map((w) => `> ${w.replace(/\n/g, " ")}`), "");
    await save();
    if (!shaped) throw new Error("C1 prerequisite was not formed: actual team and separate coordinator with running readers. Evidence retained; controls are unexercised.");

    for (const line of LINES) {
      const shapedNow = line.shaped ? await until(atWork, 20) : undefined;
      if (line.afterStudy) {
        const finished = await until(async () => studiesIn((await levels(studio, id)).units).some((study) => study.state === "completed"), 45);
        if (!finished) {
          record.lines.push({ id: line.id, skipped: "no study finished within 45 minutes" });
          md.push(`## ${line.id}`, "skipped: no study finished within 45 minutes", "");
          await save();
          continue;
        }
      }
      from = (await messages()).length;
      const before = await levels(studio, id);
      let reverted: unknown;
      if (line.revert) reverted = await studio.conversations.revert(id).catch((error) => ({ error: String(error) }));
      else await studio.conversations.send(id, line.say!);
      await quiet(studio, id, 15);
      await studio.harness.waitForIdle(BG).catch(() => undefined);
      const after = await levels(studio, id);
      const turn = turnOf(await messages(), from);
      record.lines.push({ id: line.id, said: line.say ?? "(take-back from the page)", ...(shapedNow !== undefined ? { both_steps_at_work: shapedNow } : {}), ...(reverted ? { reverted } : {}), ...turn, before, after });
      md.push(`## ${line.id}`, `said: ${line.say ?? "(take-back from the page)"}`, ...(shapedNow !== undefined ? [`both steps at work when said: ${shapedNow}`] : []), ...(reverted ? [`revert: ${JSON.stringify(reverted)}`] : []), "calls:", ...turn.calls.map((c) => `- ${c}`), ...(turn.notes.length ? ["platform notes:", ...turn.notes.map((n) => `- ${n}`)] : []), "after:", ...after.plans.flatMap((plan) => [`plan ${plan.id} ${plan.state} r${plan.revision}: ${plan.goal}`, ...plan.steps.map((s) => `  ${s}`)]), ...flat(after.units), "words:", ...turn.words.map((w) => `> ${w.replace(/\n/g, " ")}`), "");
      await save();
    }
  } finally {
    await save().catch(() => undefined);
    await studio.close();
  }
});
