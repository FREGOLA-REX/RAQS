// §65 on a real model: a Chinese request that hands work on, against an English method entry, with recall_translation
// on or off (RAQS_RECALL). Skipped unless RAQS_LIVE_ROOT names a fresh clone of sse50-ui whose settings.json names gpt-5-nano
// for every role. The request asks for a plan only, so the turn ends with it. Writes <root>/live-out/recall-<state>.json:
// what the turn was shown of the method (in full or by its headline), the plan's steps and the methods it applied, and
// the assistant's words, for reading.
//
//   RAQS_LIVE_ROOT=… RAQS_RECALL=on node --test --test-timeout=3600000 test/recall-live.test.ts

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { conversationId } from "../src/agent/documents.ts";
import { PlanDoc } from "../src/agent/plan.ts";
import { createStudioModels, parseModelChoice } from "../src/models/index.ts";
import { Studio } from "../src/studio.ts";
import { PROFILE, PROJECT, PYTHON, QUIET_SWITCHES } from "./support.ts";

const ROOT = process.env.RAQS_LIVE_ROOT;
const STATE = process.env.RAQS_RECALL === "off" ? "off" : "on";
const MODEL = parseModelChoice(process.env.RAQS_LIVE_MODEL ?? "codex/gpt-5-nano:high");
const METHOD = "When a comparison uses index members: check point-in-time membership with the member that owns data checks before any study, and hand the coverage note along with the study.";
const REQUEST = "在上证50成分股上比较20日动量和20日反转扣费后的表现。先只做个计划给我看，先不要开始执行。";

test(`recall_translation ${STATE}: a Chinese request that hands work on, against an English method entry`, { skip: !ROOT }, async () => {
  const models = createStudioModels(join(ROOT!, "credentials.json"));
  const studio = await Studio.open({ projectDir: PROJECT, root: ROOT!, python: PYTHON, profile: PROFILE, credentials: join(ROOT!, "credentials.json"), switches: { ...QUIET_SWITCHES, recall_translation: STATE }, model: MODEL, models });
  try {
    const saved = await studio.engine.saveMemory({ scope: "organization", owner: "", kind: "method", text: METHOD, source: { conversation: "recall-live" } });
    const { id } = await studio.conversations.create();
    const started = Date.now();
    await studio.conversations.send(id, REQUEST);
    // The turn ends with the plan; work it started anyway is waited for at most half an hour. The turn-end reading
    // comes after a turn commits, and its reminder is the conversation's next input: done is when nothing new comes for
    // a minute (on the first run Studio closed under the reminder).
    const conversation = await studio.conversations.conversation(id);
    const until = Date.now() + 30 * 60_000;
    for (let count = -1; Date.now() < until; ) {
      await Promise.race([studio.harness.waitForIdle(BG), delay(5 * 60_000)]);
      await delay(60_000);
      const now = (await conversation.context(BG)).messages.length;
      if (now === count) break;
      count = now;
    }
    const messages = (await conversation.context(BG)).messages;
    const said = messages.flatMap((message) => (message.role === "assistant" ? message.content.flatMap((block) => (block.type === "text" ? [block.text] : block.type === "toolCall" ? [`→ ${block.name}`] : [])) : message.role === "user" ? [`USER: ${typeof message.content === "string" ? message.content : message.content.map((part) => (part.type === "text" ? part.text : "")).join("")}`.slice(0, 300)] : []));
    const plans = (await studio.harness.snapshot(PlanDoc, conversationId(id)!, BG))?.plans ?? {};
    const out = {
      state: STATE,
      method: { id: saved.id, version: saved.version },
      seconds: Math.round((Date.now() - started) / 1000),
      plans: Object.values(plans).map((plan) => ({ goal: plan.goal, steps: plan.steps.map((step) => ({ id: step.id, title: step.title, assignee: step.assignee })), methods: plan.made?.by === "planner" ? plan.made.methods : [] })),
      said,
    };
    await mkdir(join(ROOT!, "live-out"), { recursive: true });
    await writeFile(join(ROOT!, "live-out", `recall-${STATE}.json`), JSON.stringify(out, null, 2));
  } finally {
    await studio.close();
  }
});
