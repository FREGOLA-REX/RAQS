// A scenario on a real model, step by step from a JSON file (the test session's constructed chains: G2 and S1 of
// research/2026-10-24-constructed-chain-tests.md and research/2026-10-24-agent-layer-integration-coverage.md). Skipped
// unless RAQS_SCENARIO (the file) and RAQS_LIVE_ROOT (a fresh clone of sse50-ui, every model role gpt-5-nano in its
// settings.json) are set. RAQS_SCENARIO_STEPS runs a range ("1-5", "6-"), so an approval on the Agents page can go between
// two runs; the conversations' names live in <root>/scenario-state.json. Each "record" step writes, under
// RAQS_LIVE_OUT (default <root>/live-out): <name>-conversations.md (every named conversation and the units under it, and
// the conversation learning works in), <name>-state.json (curator, proposals by state, organization, plans and units)
// and <name>-calls.json (model calls made outside conversations).
//
// Steps: {"do": "agent", "id", "asset", "parent"?, "routing"?, "handoff"?} installs an agent as an operator would;
// {"do": "project", "as", "name"}; {"do": "ask", "as", "text", "agent"?, "project"?, "settle"?} opens a conversation;
// {"do": "say", "to", "text", "settle"?}; "settle": false goes on without waiting for the work to rest, for a control said
// while work runs; {"do": "wait", "to", "mode"?, "status", "minutes"?, "settle"?} waits until a unit under that conversation (of that
// mode: team, research, general) reaches the status ("settled": every unit of the mode has ended), then with settle until the conversation's turn
// after it rests; {"do": "learn"}; {"do": "check", "rounds"}; {"do": "adopt", "kind",
// "note", "optional"?} adopts the newest waiting learned candidate of that asset kind as the Learning page does (a failed
// review through the user's own receipt), recorded as such
// (optional: none waiting is logged and the scenario goes on);
// {"do": "maintain", "minutes"?} nudges the Memory Maintainer and waits until no memory event waits; {"do": "takeback",
// "kind", "note"} takes back the newest adopted learned change of that kind the way the Learning page does;
// {"do": "link", "project", "titles"} binds the Library sources whose titles contain those pieces to a scenario project;
// {"do": "record", "name"}.
//
//   RAQS_SCENARIO=<absolute path>/research/constructed/g2.json RAQS_LIVE_ROOT=… RAQS_SCENARIO_STEPS=1-5 node --test --test-timeout=14400000 test/scenario-live.test.ts
// (absolute, since a run from a freeze resolves a relative path against the freeze, which has no scenario written after it)

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { conversationId } from "../src/agent/documents.ts";
import { PlanDoc } from "../src/agent/plan.ts";
import { WorkDoc } from "../src/agent/work.ts";
import type { JsonObject } from "../src/engine/client.ts";
import { CuratorDoc } from "../src/learning/curator.ts";
import { createStudioModels, parseModelChoice } from "../src/models/index.ts";
import { Studio } from "../src/studio.ts";
import { PROJECT, PYTHON, proposeBuild } from "./support.ts";
import { workReturnedTo } from "./work-receiver.ts";

const FILE = process.env.RAQS_SCENARIO;
const ROOT = process.env.RAQS_LIVE_ROOT;
// A live run uses the product's own profile, retrieval models included (§69): test/support.ts's PROFILE drops them
// for scripted tests. RAQS_LIVE_PROFILE names another, such as a light one for A/B roots (94, 10-25).
const PROFILE = process.env.RAQS_LIVE_PROFILE ?? join(PROJECT, "profiles", "local.json");
const OUT = process.env.RAQS_LIVE_OUT ?? (ROOT ? join(ROOT, "live-out") : "");
const MODEL = parseModelChoice(process.env.RAQS_LIVE_MODEL ?? "codex/gpt-5-nano:high");
// Main-model capability probes keep the independently selected evaluator unchanged (handoff §8).
const EVALUATOR = parseModelChoice(process.env.RAQS_LIVE_EVALUATOR ?? "codex/gpt-5-nano:high");

type Step = { do: string; as?: string; to?: string; text?: string; agent?: string; project?: string; id?: string; asset?: JsonObject; parent?: string; routing?: string; handoff?: JsonObject; name?: string; rounds?: number; kind?: string; note?: string; settle?: boolean; mode?: string; status?: string; minutes?: number; optional?: boolean; titles?: string[]; learned_from_step?: number };
type Scenario = { title: string; switches?: Record<string, string>; steps: Step[] };
type State = { conversations: Record<string, string>; projects: Record<string, string>; requests?: Record<number, string>; adopted: { step: number; proposal: string; asset: string; via: string; review?: "passed" | "failed" }[]; takenBack?: { step: number; proposal: string; asset: string; via: string }[] };
type Call = { at: string; system: string; prompt: string; reply: unknown };

const ENDED = ["done", "blocked", "failed", "stopped", "timed_out", "cancelled", "discarded"];

async function going(studio: Studio, keys: string[]) {
  const pending = [...keys], seen = new Set<string>();
  for (const key of pending) {
    if (seen.has(key)) continue;
    seen.add(key);
    const id = conversationId(key);
    if (!id) continue;
    if (await studio.conversations.busy(key).catch(() => false) || studio.extensions.turnEnd.reading(id)) return true;
    const units = (await studio.harness.snapshot(WorkDoc, id, BG))?.units ?? {};
    const parent = await studio.harness.conversation(id, BG);
    if (!parent || !(await workReturnedTo(units, parent, BG))) return true;
    pending.push(...Object.values(units).map((unit) => String(unit.conversation)));
  }
  return false;
}

/** Whether a unit under the conversation, at any depth, has reached `status`, of `mode` when named. */
const SETTLED = ["done", "blocked", "failed", "timed_out", "stopped", "discarded"];

/** Every unit of `mode` under the conversation (any depth) has ended, and there is one: a team that failed or blocked
 * has still ended. Any one ended was not enough: on r56 the wait passed in 20 s while c1's team still ran, and the
 * feedback went in before its result (which unit matched was not pinned down from the records; 94, 10-25). */
async function allSettled(studio: Studio, key: string, mode?: string): Promise<boolean> {
  const states: string[] = [];
  const walk = async (conversation: string, depth: number): Promise<void> => {
    if (depth > 4) return;
    for (const unit of Object.values((await studio.harness.snapshot(WorkDoc, conversationId(conversation)!, BG))?.units ?? {})) {
      if (!mode || unit.mode === mode) states.push(unit.status);
      await walk(String(unit.conversation), depth + 1);
    }
  };
  await walk(key, 0);
  return states.length > 0 && states.every((status) => SETTLED.includes(status));
}

async function reached(studio: Studio, key: string, status: string, mode?: string, depth = 0): Promise<boolean> {
  if (status === "settled") return allSettled(studio, key, mode);
  if (depth > 4) return false;
  for (const unit of Object.values((await studio.harness.snapshot(WorkDoc, conversationId(key)!, BG))?.units ?? {})) {
    if (unit.status === status && (!mode || unit.mode === mode)) return true;
    if (await reached(studio, String(unit.conversation), status, mode, depth + 1)) return true;
  }
  return false;
}

/** Until the conversation and its units rest (a follow-up may resume a unit a moment later), or `minutes` pass. */
async function settle(studio: Studio, key: string, minutes: number) {
  const deadline = Date.now() + minutes * 60_000;
  while (Date.now() < deadline) {
    await Promise.race([studio.harness.waitForIdle(BG), delay(60_000)]);
    if (!(await going(studio, [key]))) {
      await delay(20_000);
      if (!(await going(studio, [key]))) return;
    }
    await delay(5_000);
  }
}

/** Learning until it rests: three quiet passes ten seconds apart, counted only while the user's conversations rest and
 * the curator owes nothing on recent work: every feedback it has seen is judged, and every signal it recorded has opened
 * its study or waited fifteen minutes (then it pools for recurrence). On r36 the study opened a minute after the old
 * passes had gone quiet, so the run closed the Studio on it (AB1b on-1). */
async function learn(studio: Studio, keys: string[], step: number) {
  const since = Date.now() - 10 * 60_000;
  await delay(60_000);
  const deadline = Date.now() + 90 * 60_000;
  const owed = async () => {
    const doc = await studio.harness.snapshot(CuratorDoc, BG);
    // Feedback is judged at once; a plain request seen waits for the daily periodic check, so it is not owed here (on
    // AB1b on-1 such marks held the step to its 90-minute deadline).
    const seen = Object.entries((doc?.seen ?? {}) as Record<string, { at: number; feedback?: unknown }>).some(([root, mark]) => mark.at >= since && mark.feedback !== undefined && !doc?.judged?.[root]);
    const opening = Object.values((doc?.signals ?? {}) as Record<string, { at: number; leg?: string }>).some((signal) => signal.at >= since && !signal.leg && Date.now() - signal.at < 15 * 60_000);
    return seen || opening;
  };
  let quiet = 0;
  while (Date.now() < deadline && quiet < 3) {
    if (await going(studio, keys)) {
      quiet = 0;
      await delay(10_000);
      continue;
    }
    const more = await studio.curator.checkOnce();
    const legs = Object.values((await studio.harness.snapshot(CuratorDoc, BG))?.legs ?? {});
    let rest = false;
    if (!more && legs.every((leg) => leg.settled !== undefined)) {
      const checked = await studio.checks.checkOnce();
      const desk = (await studio.harness.snapshot(CuratorDoc, BG))?.desk;
      const running = desk ? Object.values((await studio.harness.snapshot(WorkDoc, conversationId(desk)!, BG))?.units ?? {}).some((unit) => !ENDED.includes(unit.status)) : false;
      rest = !checked && !running && !(await owed());
    }
    quiet = rest ? quiet + 1 : 0;
    await delay(rest ? 10_000 : 5_000);
  }
  if (quiet < 3) {
    const curator = await studio.harness.snapshot(CuratorDoc, BG);
    const legs = Object.entries(curator?.legs ?? {}).filter(([, leg]) => leg.settled === undefined);
    const pending = await Promise.all(legs.map(async ([study, leg]) => ({ study, leg, state: await studio.engine.study(study).then(value => value.state, () => "unavailable") })));
    await writeFile(join(OUT, `step-${step}-learning-incomplete.json`), JSON.stringify({ step, status: "incomplete", reason: "The learning wait reached its bound without three quiet passes", pending, curator, at: new Date().toISOString() }, null, 2));
    throw new Error(`step ${step}: learning_wait_incomplete; existing evidence is preserved in step-${step}-learning-incomplete.json`);
  }
}

/** A conversation's messages, and those of every unit under it, as text. */
async function transcript(studio: Studio, key: string, depth = 0): Promise<string[]> {
  const conversation = await studio.harness.conversation(conversationId(key)!, BG);
  if (!conversation) return [`(no conversation ${key})`];
  const lines = [`${"#".repeat(depth + 2)} conversation ${key}`];
  for (const message of (await conversation.context(BG)).messages as Message[]) {
    if (message.role === "system") continue;
    const parts = typeof message.content === "string" ? [message.content] : message.content.map((part) => (part.type === "text" ? part.text : part.type === "toolCall" ? `CALL ${part.name} ${JSON.stringify(part.arguments)}` : `[${part.type}]`));
    lines.push(`--- ${message.role}${message.role === "toolResult" ? ` ${message.toolName}${message.isError ? " ERROR" : ""}` : ""}`, ...parts.map((part) => part.slice(0, 4000)));
  }
  for (const [name, unit] of Object.entries((await studio.harness.snapshot(WorkDoc, conversationId(key)!, BG))?.units ?? {})) {
    lines.push(`(unit ${name} ${unit.title}: ${unit.status})`);
    if (depth < 3) lines.push(...(await transcript(studio, String(unit.conversation), depth + 1)));
  }
  return lines;
}

async function record(studio: Studio, state: State, calls: Call[], name: string) {
  await mkdir(OUT, { recursive: true });
  const curator = await studio.harness.snapshot(CuratorDoc, BG);
  const parts: string[] = [];
  for (const key of Object.values(state.conversations)) parts.push(...(await transcript(studio, key)));
  if (curator?.desk) parts.push("# The conversation learning works in", ...(await transcript(studio, curator.desk)));
  const proposals = Object.fromEntries(await Promise.all((["draft", "adopted", "superseded", "rejected"] as const).map(async (item) => [item, await studio.engine.proposals(item)] as const)));
  const work: Record<string, unknown> = {};
  for (const [as, key] of Object.entries(state.conversations)) {
    work[as] = { plans: (await studio.harness.snapshot(PlanDoc, conversationId(key)!, BG))?.plans ?? {}, units: (await studio.harness.snapshot(WorkDoc, conversationId(key)!, BG))?.units ?? {} };
  }
  await writeFile(join(OUT, `${name}-conversations.md`), parts.join("\n\n"));
  await writeFile(join(OUT, `${name}-state.json`), JSON.stringify({ state, curator, proposals, organization: await studio.engine.organization(), work }, null, 1));
  await writeFile(join(OUT, `${name}-calls.json`), JSON.stringify(calls, null, 1));
}

function range(spec: string | undefined, length: number): [number, number] {
  if (!spec) return [1, length];
  const [from, to] = spec.split("-");
  return [Number(from) || 1, to ? Number(to) : length];
}

test(`a scenario on a real model: ${FILE ?? "(none)"}`, { skip: !FILE || !ROOT }, async () => {
  const scenario = JSON.parse(await readFile(resolve(PROJECT, FILE!), "utf8")) as Scenario;
  const statePath = join(ROOT!, "scenario-state.json");
  const state: State = existsSync(statePath) ? JSON.parse(await readFile(statePath, "utf8")) : { conversations: {}, projects: {}, adopted: [] };
  const calls: Call[] = [];
  const models = createStudioModels(join(ROOT!, "credentials.json"));
  const complete = models.completeSimple.bind(models);
  models.completeSimple = (async (model, context, options) => {
    const reply = await complete(model, context, options);
    const last = context.messages.at(-1);
    calls.push({ at: new Date().toISOString(), system: context.systemPrompt ?? "", prompt: typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? ""), reply: reply.content });
    return reply;
  }) as typeof models.completeSimple;
  // The Studio's options as this build names them: switches from §61, the planner flag before.
  const options = { projectDir: PROJECT, root: ROOT!, python: PYTHON, profile: PROFILE, credentials: join(ROOT!, "credentials.json"), model: MODEL, models, planner: true, switches: { planner: "on", ...(scenario.switches ?? {}) } };
  const studio = await Studio.open(options as unknown as Parameters<typeof Studio.open>[0]);
  studio.settings.setModel(EVALUATOR, "evaluator");
  const [from, to] = range(process.env.RAQS_SCENARIO_STEPS, scenario.steps.length);
  // A candidate is this scenario's when it was learned from one of the scenario's conversations: a root cloned from a base
  // holds older drafts too (S1 on r60, step 19 adopted one learned from conversation 4365 of the base; 94, 10-25).
  const ours = (item: { learned_from?: { conversation: string }[] }) => (item.learned_from ?? []).some((source) => Object.values(state.conversations).includes(source.conversation));
  const sendStep = async (step: number, key: string, text: string) => {
    // Admission reserves this id even when the native inbox queues the input. TurnDoc names the active request, which
    // may still be the preceding one or absent before the first generation (takeover run14 caught that race).
    const requestId = randomUUID();
    const root = `${key}/${requestId}`;
    await studio.conversations.send(key, text, { requestId });
    (state.requests ??= {})[step] = root;
    await writeFile(statePath, JSON.stringify(state, null, 1));
  };
  try {
    for (let index = from; index <= Math.min(to, scenario.steps.length); index++) {
      const step = scenario.steps[index - 1]!;
      const at = new Date().toISOString();
      if (step.do === "agent") {
        const proposal = await proposeBuild(studio.engine, { build_id: `build-${step.id}`, asset_id: step.id!, asset: step.asset!, record: { note: "operator installation for the scenario" }, rationale: "Scenario setup", parent_version: null });
        await studio.engine.decideProposal(proposal.proposal_id, await studio.engine.reviewProposal(proposal.proposal_id, { reviewer: "test operator", findings: [{ checked: "content" }], passed: true }), true);
        if (step.parent || step.routing || step.handoff) {
          const organization = await studio.engine.organization();
          const node = organization.tree.nodes[step.id!]!;
          await studio.engine.editOrganization({ nodes: { ...organization.tree.nodes, [step.id!]: { ...node, ...(step.parent ? { parent: step.parent } : {}), ...(step.routing ? { routing: step.routing } : {}), ...(step.handoff ? { handoff: step.handoff } : {}) } as typeof node } }, organization.version, "Scenario setup: where the agent sits and how work reaches it");
        }
      } else if (step.do === "project") {
        state.projects[step.as!] = (await studio.engine.createProject({ name: step.name! } as never)).id;
      } else if (step.do === "link") {
        // Library sources bound to a scenario's project, found by a piece of their title (R1's in-project run).
        const { items } = await studio.engine.resourceCatalog(500);
        for (const piece of step.titles ?? []) {
          const found = items.filter((item) => item.title.includes(piece));
          if (found.length !== 1) throw new Error(`step ${index}: "${piece}" names ${found.length} sources, not one`);
          await studio.engine.linkProject(state.projects[step.project!]!, "resource", found[0]!.id);
        }
      } else if (step.do === "ask") {
        const key = (await studio.conversations.create(step.text!.slice(0, 60), { ...(step.agent ? { agent: step.agent } : {}), ...(step.project ? { project: state.projects[step.project] } : {}) })).id;
        state.conversations[step.as!] = key;
        await writeFile(statePath, JSON.stringify(state, null, 1));
        await sendStep(index, key, step.text!);
        if (step.settle !== false) await settle(studio, key, 60);
      } else if (step.do === "say") {
        const key = state.conversations[step.to!]!;
        await sendStep(index, key, step.text!);
        if (step.settle !== false) await settle(studio, key, 60);
      } else if (step.do === "wait") {
        const key = state.conversations[step.to!]!;
        const deadline = Date.now() + (step.minutes ?? 60) * 60_000;
        while (!(await reached(studio, key, step.status!, step.mode))) {
          if (Date.now() > deadline) throw new Error(`step ${index}: no ${step.mode ?? ""} unit under ${step.to} reached ${step.status} in ${step.minutes ?? 60} minutes`);
          await delay(5_000);
        }
        // The answer the unit's result brings comes after it: "settle" waits for that turn too (S1 on r54: the feedback
        // went in while the team still ran, so phase 3 met no finished comparison; 94, 10-25).
        if (step.settle) await settle(studio, key, 60);
      } else if (step.do === "learn") {
        await learn(studio, Object.values(state.conversations), index);
      } else if (step.do === "check") {
        await delay(60_000);
        for (let round = 0, idle = 0; round < (step.rounds ?? 6) && idle < 3; round++) {
          if (await studio.curator.checkOnce()) idle = 0;
          else {
            idle += 1;
            await delay(10_000);
          }
        }
      } else if (step.do === "adopt") {
        const requested = step.learned_from_step === undefined ? undefined : state.requests?.[step.learned_from_step];
        if (step.learned_from_step !== undefined && !requested) throw new Error(`step ${index}: no recorded request for learned_from_step ${step.learned_from_step}`);
        const curator = requested ? await studio.harness.snapshot(CuratorDoc, BG) : undefined;
        const waiting = (await studio.engine.proposals("draft")).filter((item) => item.source.startsWith("study-") && item.asset.kind === step.kind && item.reviews.length && ours(item) && (!requested || (curator?.legs?.[item.source]?.roots ?? []).some((root) => root === requested || root.startsWith(`${requested}#`))));
        const chosen = waiting.at(-1);
        if (!chosen && step.optional) {
          console.log(`step ${index}: no reviewed learned candidate of kind ${step.kind} is waiting; optional, so the scenario goes on`);
          continue;
        }
        if (!chosen) throw new Error(`step ${index}: no reviewed learned candidate of kind ${step.kind} is waiting`);
        // As the Learning page adopts (POST /api/proposals/:id/decide): on a passed review directly; on a failed one
        // ("Adopt anyway") through the user's own receipt, so the platform's no is never turned into a yes and the run
        // records an adoption against the platform's review (S1 on r51, step 13: the engine refused the failed receipt).
        const review = chosen.reviews.at(-1)!;
        const receipt = review.passed
          ? review.artifact_id
          : await studio.engine.reviewProposal(chosen.id, { reviewer: "the user", findings: [{ aspect: "decision", verdict: "adopted", reasons: "Adopted by the user after reading the platform's notes" }], passed: true });
        if (!review.passed) console.log(`step ${index}: the platform's review did not pass ${chosen.id}; adopted anyway, as the user can`);
        await studio.engine.decideProposal(chosen.id, receipt, true);
        state.adopted.push({ step: index, proposal: chosen.id, asset: chosen.asset_id, via: `api: ${step.note ?? "scenario"}`, review: review.passed ? "passed" : "failed" });
      } else if (step.do === "maintain") {
        const deadline = Date.now() + (step.minutes ?? 30) * 60_000;
        studio.extensions.maintainer.nudge();
        while ((await studio.engine.memoryEvents(true)).events.length && Date.now() < deadline) await delay(10_000);
      } else if (step.do === "takeback") {
        // The Learning page's take-back (POST /api/proposals/:id/take-back), on the newest adopted learned change of the kind.
        const owned = new Set(state.adopted.map((item) => item.proposal));
        const adopted = (await studio.engine.proposals("adopted")).filter((item) => item.source.startsWith("study-") && item.asset.kind === step.kind && owned.has(item.id) && ours(item));
        const chosen = adopted.at(-1);
        if (!chosen && step.optional) {
          console.log(`step ${index}: no adopted learned change of kind ${step.kind}; optional, so the scenario goes on`);
          continue;
        }
        if (!chosen) throw new Error(`step ${index}: no adopted learned change of kind ${step.kind}`);
        await studio.engine.takeBack(chosen.id, step.note ?? "Taken back by the user");
        (state.takenBack ??= []).push({ step: index, proposal: chosen.id, asset: chosen.asset_id, via: `api: ${step.note ?? "scenario"}` });
      } else if (step.do === "record") {
        await record(studio, state, calls, step.name!);
      } else {
        throw new Error(`step ${index}: unknown step ${step.do}`);
      }
      await writeFile(statePath, JSON.stringify(state, null, 1));
      console.log(`step ${index} ${step.do}${step.as ?? step.to ? ` ${step.as ?? step.to}` : ""} done (${at} → ${new Date().toISOString()})`);
    }
  } finally {
    await studio.close();
  }
});
