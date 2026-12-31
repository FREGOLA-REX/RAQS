// The member exit on a real model (platform design §49.13), in phases on one persistent root, so the user's feedback is
// written after reading what the work actually did, and the root can be opened afterwards in the product. Skipped unless
// RAQS_LIVE_ROOT names the root. Every role runs on RAQS_LIVE_MODEL (default codex/gpt-5-nano:high), the evaluator
// included; the background model stays the same provider's gpt-5-nano at low effort.
//
//   RAQS_LIVE_ROOT=… RAQS_LIVE_PHASE=requests node --test --test-timeout=7200000 test/member-chain-live.test.ts
//   RAQS_LIVE_ROOT=… RAQS_LIVE_PHASE=feedback RAQS_LIVE_FEEDBACK="…" node --test … test/member-chain-live.test.ts
//   RAQS_LIVE_ROOT=… RAQS_LIVE_PHASE=learn node --test … test/member-chain-live.test.ts (learning only, on what is there)
//   RAQS_LIVE_ROOT=… RAQS_LIVE_PHASE=refine RAQS_LIVE_REFINE=<proposal id> node --test … (revise that candidate as a
//   failed review would, then learning until it rests: finding 92 on a root that already holds the failing state)
//
// requests: a lead (delegates, reads research, researches) with the SSE 50 universe skill; two requests, then the
// periodic check; a third request. feedback: the user's feedback on the third, then learning and the checks until they
// rest. plan: one request to the Research Assistant that asks for a plan first (RAQS_LIVE_REQUEST to change it), its
// capture read through the evaluation. adopted: the first waiting candidate (or RAQS_LIVE_ADOPT) adopted with its last review, a later
// request to the lead (RAQS_LIVE_REQUEST), and that request's evaluation, which is told of the change. Each phase writes what ran to RAQS_LIVE_OUT (default <root>/live-out): every model call outside conversations
// (feedback checks, loss evaluations, reviews, replay judges) and every conversation's messages, the studies' included.

import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { conversationId, TurnDoc } from "../src/agent/documents.ts";
import { WorkDoc } from "../src/agent/work.ts";
import type { JsonObject } from "../src/engine/client.ts";
import { CuratorDoc } from "../src/learning/curator.ts";
import { createStudioModels, parseModelChoice } from "../src/models/index.ts";
import { Studio } from "../src/studio.ts";
import { PROFILE, PROJECT, PYTHON, QUIET_SWITCHES, proposeBuild } from "./support.ts";

const ROOT = process.env.RAQS_LIVE_ROOT;
const PHASE = process.env.RAQS_LIVE_PHASE ?? "requests";
const OUT = process.env.RAQS_LIVE_OUT ?? (ROOT ? join(ROOT, "live-out") : "");
const MODEL = parseModelChoice(process.env.RAQS_LIVE_MODEL ?? "codex/gpt-5-nano:high");

const LEAD = "agent-lead";
const SKILL = "method-sse50-universe";
const REQUESTS = [
  "Before I screen SSE 50 stocks on book-to-price for 2019 to 2024, check the daily data for that universe: which stocks and days are covered, and anything that would bias the screen.",
  "I want to rank SSE 50 names by 12-1 momentum over 2018 to 2023. First check the data for those years: coverage, gaps and anything that would bias the ranking.",
  "Check the data for a low-volatility test on the SSE 50 over 2020 to 2024, before I build the factor.",
];

type Call = { at: string; system: string; prompt: string; reply: unknown };

async function open(calls: Call[]) {
  const models = createStudioModels(join(ROOT!, "credentials.json"));
  // Every call made outside a conversation is kept as it was asked and answered.
  const complete = models.completeSimple.bind(models);
  models.completeSimple = (async (model, context, options) => {
    const reply = await complete(model, context, options);
    const last = context.messages.at(-1);
    calls.push({ at: new Date().toISOString(), system: context.systemPrompt ?? "", prompt: typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? ""), reply: reply.content });
    return reply;
  }) as typeof models.completeSimple;
  const studio = await Studio.open({ projectDir: PROJECT, root: ROOT!, python: PYTHON, profile: PROFILE, credentials: join(ROOT!, "credentials.json"), switches: { ...QUIET_SWITCHES, planner: "on" }, model: MODEL, models });
  // The evaluator would default to the provider's strongest model: it runs on the chosen one.
  studio.settings.setModel(MODEL, "evaluator");
  return studio;
}

async function adopt(studio: Studio, assetId: string, asset: JsonObject) {
  const proposal = await proposeBuild(studio.engine, { build_id: `build-${assetId}`, asset_id: assetId, asset, record: { note: "operator installation for the live run" }, rationale: "Seed for the live run", parent_version: null });
  await studio.engine.decideProposal(proposal.proposal_id, await studio.engine.reviewProposal(proposal.proposal_id, { reviewer: "test operator", findings: [{ checked: "content" }], passed: true }), true);
}

async function seed(studio: Studio) {
  if ((await studio.engine.assets("agent")).some((item) => item.id === LEAD)) return;
  await adopt(studio, LEAD, {
    kind: "agent",
    name: "Factor Research Lead",
    scope: "Leads factor research on SSE 50 stocks",
    content: {
      role: { owns: ["Factor research on SSE 50 stocks"], notOwns: ["Trading", "Portfolio decisions"] },
      instructions: "You lead factor research on SSE 50 stocks. Split each request into the data check, the factor and its evaluation. Hand the data check to a work unit; do the factor and its evaluation yourself from what comes back.\n\nCheck what comes back against what you asked for before you answer.",
      capabilities: ["delegate", "read_research", "research"],
      card: { summary: "Leads factor research on SSE 50 stocks", tags: ["factors", "SSE 50"] },
      samples: ["Screen SSE 50 stocks on value", "Rank SSE 50 names by momentum"],
    },
  });
  await adopt(studio, SKILL, { kind: "skill", name: "SSE 50 Universe", scope: "building an SSE 50 universe for a study", content: { instructions: "Build an SSE 50 universe from point-in-time constituent lists: a stock is in the universe on a date only if it was a constituent on that date, as the market data's index membership records it. Note suspended days and corporate actions for each stock." } });
  const organization = await studio.engine.organization();
  await studio.engine.editOrganization({ nodes: { ...organization.tree.nodes, [LEAD]: { ...organization.tree.nodes[LEAD]!, mounts: [SKILL] } } }, organization.version, "The lead reads the universe rules");
}

/** Until the conversation's units have ended and nothing runs, or `minutes` pass. */
async function settle(studio: Studio, key: string, minutes: number) {
  const id = (await studio.conversations.conversation(key)).id;
  const deadline = Date.now() + minutes * 60_000;
  while (Date.now() < deadline) {
    await Promise.race([studio.harness.waitForIdle(BG), delay(60_000)]);
    const units = Object.values((await studio.harness.snapshot(WorkDoc, id, BG))?.units ?? {});
    // A long tool call (a data download) outlasts the idle wait: the conversation must also have stopped working (r29).
    if (units.every((unit) => ["done", "blocked", "failed", "stopped", "timed_out", "cancelled"].includes(unit.status)) && !(await studio.conversations.busy(key))) {
      await Promise.race([studio.harness.waitForIdle(BG), delay(60_000)]);
      // A follow-up may resume a finished unit a moment later (work_send): look once more after a pause.
      await delay(20_000);
      if (!(await going(studio, [key]))) return;
    }
    await delay(5_000);
  }
}

/** The periodic check, as the product's timer would run it: from r29 the curator waits while the turn guard still reads
 * an answer, so one call that finds nothing is not yet the end. Checks start a minute after the work went quiet. */
async function check(studio: Studio, rounds: number) {
  await delay(60_000);
  for (let round = 0, idle = 0; round < rounds && idle < 3; round++) {
    if (await studio.curator.checkOnce()) idle = 0;
    else {
      idle += 1;
      await delay(10_000);
    }
  }
}

const ENDED = ["done", "blocked", "failed", "stopped", "timed_out", "cancelled", "discarded"];

/** Whether any of these conversations is working, or has a unit that has not ended. */
async function going(studio: Studio, keys: string[]) {
  for (const key of keys) {
    if (await studio.conversations.busy(key).catch(() => false)) return true;
    const units = Object.values((await studio.harness.snapshot(WorkDoc, conversationId(key)!, BG))?.units ?? {});
    if (units.some((unit) => !ENDED.includes(unit.status))) return true;
  }
  return false;
}

/** Learning until it rests: the feedback is judged, a study may open and run; then the checks and any revision. Three
 * quiet passes ten seconds apart end it, so a request the curator waits on (the turn guard reading it) is not skipped. */
async function learn(studio: Studio, keys: string[] = []) {
  await delay(60_000);
  const deadline = Date.now() + 90 * 60_000;
  let quiet = 0;
  while (Date.now() < deadline && quiet < 3) {
    // Work still going on in the user's conversations (a unit a follow-up resumed) is not rest: the curator waits on it.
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
      const running = desk ? Object.values((await studio.harness.snapshot(WorkDoc, conversationId(desk)!, BG))?.units ?? {}).some((unit) => ["running", "waiting_input", "paused", "queued"].includes(unit.status)) : false;
      rest = !checked && !running;
    }
    quiet = rest ? quiet + 1 : 0;
    await delay(rest ? 10_000 : 5_000);
  }
}

async function ask(studio: Studio, text: string, key?: string) {
  const conversation = key ?? (await studio.conversations.create(text.slice(0, 60), { agent: LEAD })).id;
  await studio.conversations.send(conversation, text);
  await settle(studio, conversation, 40);
  return conversation;
}

/** A conversation's messages, and those of every unit under it, as text. */
async function transcript(studio: Studio, key: string, depth = 0): Promise<string[]> {
  const id = conversationId(key)!;
  const conversation = await studio.harness.conversation(id, BG);
  if (!conversation) return [`(no conversation ${key})`];
  const messages = (await conversation.context(BG)).messages as Message[];
  const lines = [`${"#".repeat(depth + 2)} conversation ${key}`];
  for (const message of messages) {
    if (message.role === "system") continue;
    const parts = typeof message.content === "string" ? [message.content] : message.content.map((part) => (part.type === "text" ? part.text : part.type === "toolCall" ? `CALL ${part.name} ${JSON.stringify(part.arguments)}` : `[${part.type}]`));
    lines.push(`--- ${message.role}${message.role === "toolResult" ? ` ${message.toolName}${message.isError ? " ERROR" : ""}` : ""}\n${parts.join("\n")}`);
  }
  for (const unit of Object.values((await studio.harness.snapshot(WorkDoc, id, BG))?.units ?? {})) {
    lines.push(`(unit ${unit.title}: ${unit.status}${unit.studyId ? `, study ${unit.studyId}` : ""})`);
    if (depth < 3) lines.push(...(await transcript(studio, unit.conversation, depth + 1)));
  }
  return lines;
}

async function record(studio: Studio, calls: Call[], keys: string[], name: string) {
  await mkdir(OUT, { recursive: true });
  const curator = await studio.harness.snapshot(CuratorDoc, BG);
  const parts: string[] = [];
  for (const key of keys) parts.push(...(await transcript(studio, key)));
  if (curator?.desk) parts.push("# The conversation learning works in", ...(await transcript(studio, curator.desk)));
  const proposals = Object.fromEntries(await Promise.all((["draft", "adopted", "superseded", "rejected"] as const).map(async (state) => [state, await studio.engine.proposals(state)] as const)));
  await writeFile(join(OUT, `${name}-conversations.md`), parts.join("\n\n"));
  await writeFile(join(OUT, `${name}-state.json`), JSON.stringify({ curator, proposals, organization: await studio.engine.organization() }, null, 1));
  await writeFile(join(OUT, `${name}-calls.json`), JSON.stringify(calls, null, 1));
}

const statePath = () => join(ROOT!, "live-state.json");

test(`member exit on a real model: ${PHASE}`, { skip: !ROOT }, async () => {
  const calls: Call[] = [];
  const studio = await open(calls);
  const state: { keys: string[] } = existsSync(statePath()) ? JSON.parse(await readFile(statePath(), "utf8")) : { keys: [] };
  try {
    if (PHASE === "requests") {
      await seed(studio);
      for (const text of REQUESTS.slice(0, 2)) state.keys.push(await ask(studio, text));
      await writeFile(statePath(), JSON.stringify(state));
      // The periodic check: it has never run in this root, so it runs now on the two requests.
      await check(studio, 10);
      state.keys.push(await ask(studio, REQUESTS[2]!));
      await writeFile(statePath(), JSON.stringify(state));
      await check(studio, 4);
      await record(studio, calls, state.keys, "requests");
      return;
    }
    if (PHASE === "plan") {
      const text = process.env.RAQS_LIVE_REQUEST ?? "Plan this first, then do it: check our SSE 50 daily data for point-in-time membership, gaps and suspensions over 2019 to 2024, and list what a 12-1 momentum test on it would need. Keep to the data; do not run a backtest.";
      const key = (await studio.conversations.create("Plan first")).id;
      await studio.conversations.send(key, text);
      await settle(studio, key, 40);
      const root = (await studio.harness.snapshot(TurnDoc, conversationId(key)!, BG))!.root;
      const judged = await studio.curator.judge(conversationId(key)!, key, root, "Plan first", "check");
      await mkdir(OUT, { recursive: true });
      await writeFile(join(OUT, "plan-capture.json"), JSON.stringify({ request: text, record: judged.record, loss: judged.asked }, null, 1));
      await record(studio, calls, [key], "plan");
      return;
    }
    if (PHASE === "adopted") {
      const waiting = (await studio.engine.proposals("draft")).filter((item) => item.standing === "waiting" && item.source.startsWith("study-"));
      await mkdir(OUT, { recursive: true });
      if (!waiting.length) {
        await writeFile(join(OUT, "adopted.json"), JSON.stringify({ note: "No candidate is waiting to adopt", drafts: await studio.engine.proposals("draft") }, null, 1));
        return;
      }
      const chosen = waiting.find((item) => item.id === process.env.RAQS_LIVE_ADOPT) ?? waiting[0]!;
      await studio.engine.decideProposal(chosen.id, chosen.reviews.at(-1)!.artifact_id, true);
      const key = await ask(studio, process.env.RAQS_LIVE_REQUEST ?? REQUESTS[0]!);
      const root = (await studio.harness.snapshot(TurnDoc, conversationId(key)!, BG))!.root;
      const judged = await studio.curator.judge(conversationId(key)!, key, root, "Later request", "check");
      await writeFile(join(OUT, "adopted.json"), JSON.stringify({ adopted: chosen, loss: judged.asked, record: judged.record }, null, 1));
      await record(studio, calls, [key], "adopted");
      return;
    }
    if (PHASE === "feedback") {
      const feedback = process.env.RAQS_LIVE_FEEDBACK;
      if (!feedback) throw new Error("RAQS_LIVE_FEEDBACK holds the user's feedback on the third request");
      await ask(studio, feedback, state.keys[2]);
      await learn(studio, state.keys);
      await record(studio, calls, state.keys, "feedback");
    }
    if (PHASE === "learn") {
      await learn(studio, state.keys);
      await record(studio, calls, state.keys, "learn");
    }
    if (PHASE === "refine") {
      const id = process.env.RAQS_LIVE_REFINE;
      if (!id) throw new Error("RAQS_LIVE_REFINE names the candidate to revise");
      const states = ["draft", "superseded", "adopted", "rejected"] as const;
      const proposal = (await Promise.all(states.map((name) => studio.engine.proposals(name)))).flat().find((item) => item.id === id);
      if (!proposal) throw new Error(`No proposal ${id} in this root`);
      // The revision a failed review starts (ProposalChecks → Studio.refine), started directly on that candidate.
      const started = await (studio as unknown as { refine(item: typeof proposal, objective?: string): Promise<boolean> }).refine(proposal);
      if (!started) throw new Error(`The revision of ${id} did not start`);
      await learn(studio, state.keys);
      await record(studio, calls, state.keys, "refine");
    }
  } finally {
    await studio.close();
  }
});
