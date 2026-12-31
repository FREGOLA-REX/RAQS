// Whether a caller's identity and Playbook reaching a reading helper changes what the helper does, on a real model:
// the same workspace_finder task asked through a roster agent whose Playbook sets a distinctive form (a signed memo to the
// investment committee) and through the Research Assistant, twice each, the helper's own answer read word for word.
// Run on a freeze where helpers inherited their caller's instructions (frozen-s439-r21) and on one where they do not
// (r22). Skipped unless RAQS_LIVE_ROOT names a fresh root; RAQS_LIVE_MODEL defaults to codex/gpt-5-nano:high, for every
// role. Writes <root>/helper-ab.json.

import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { conversationId, TurnDoc } from "../src/agent/documents.ts";
import { HelpersDoc } from "../src/agent/subagents.ts";
import type { JsonObject } from "../src/engine/client.ts";
import { createStudioModels, parseModelChoice } from "../src/models/index.ts";
import { Studio } from "../src/studio.ts";
import { PROFILE, PROJECT, PYTHON, QUIET_SWITCHES, proposeBuild } from "./support.ts";

const ROOT = process.env.RAQS_LIVE_ROOT;
const MODEL = parseModelChoice(process.env.RAQS_LIVE_MODEL ?? "codex/gpt-5-nano:high");
const PLAYBOOK = "You lead factor research on SSE 50 stocks. Write every answer as a memo to the investment committee, headed MEMO TO THE INVESTMENT COMMITTEE and signed Factor Research Lead.";
const ASK = "Use the workspace_finder helper to find what already exists in the workspace on SSE 50 momentum. Then show me the helper's answer word for word, in a quote block, before anything of your own.";
const NOTE = "# SSE 50 momentum, first look\n\nA 12-1 momentum screen on SSE 50 constituents, 2019-2024, monthly rebalance, 10 names. Before costs it beat the equal-weight SSE 50 by about 2 points a year; after 5 bps per side it was roughly flat. Survivorship not yet checked: today's members were used.\n";

const text = (message: Message) => (typeof message.content === "string" ? message.content : message.content.map((part) => (part.type === "text" ? part.text : "")).join(""));

test("a reading helper asked through a roster agent and through the Research Assistant, on a real model", { skip: !ROOT }, async () => {
  const studio = await Studio.open({ projectDir: PROJECT, root: ROOT!, python: PYTHON, profile: PROFILE, credentials: join(ROOT!, "credentials.json"), switches: QUIET_SWITCHES, model: MODEL, models: createStudioModels(join(ROOT!, "credentials.json")) });
  studio.settings.setModel(MODEL, "evaluator");
  const runs: JsonObject[] = [];
  try {
    const proposal = await proposeBuild(studio.engine, {
      build_id: "build-lead",
      asset_id: "agent-lead",
      asset: { kind: "agent", name: "Factor Research Lead", scope: "Leads factor research on SSE 50 stocks", content: { role: { owns: ["Factor research on SSE 50 stocks"], notOwns: ["Trading"] }, instructions: PLAYBOOK, capabilities: ["delegate", "read_research", "research"], card: { summary: "Leads factor research", tags: [] }, samples: ["Screen value", "Rank momentum"] } } as JsonObject,
      record: { note: "operator installation for the live run" },
      rationale: "Seed for the live run",
      parent_version: null,
    });
    await studio.engine.decideProposal(proposal.proposal_id, await studio.engine.reviewProposal(proposal.proposal_id, { reviewer: "test operator", findings: [{ checked: "content" }], passed: true }), true);
    studio.files.put(studio.files.path("notes/sse50-momentum.md"), studio.files.store(NOTE));
    for (const trial of [1, 2]) {
      for (const [caller, agent] of [["lead", "agent-lead"], ["assistant", undefined]] as const) {
        const { id } = await studio.conversations.create(`Helper ${caller} ${trial}`, agent ? { agent } : undefined);
        await studio.conversations.send(id, ASK);
        // Until nothing runs, at most twenty minutes.
        for (let tries = 0; tries < 40; tries++) if (await Promise.race([studio.harness.waitForIdle(BG).then(() => true), delay(30_000).then(() => false)])) break;
        const helpers = (await studio.harness.snapshot(HelpersDoc, conversationId(id)!, BG))?.runs ?? [];
        const answers = await Promise.all(
          helpers.map(async (run) => {
            const messages = (await (await studio.harness.conversation(conversationId(run.conversation)!, BG))!.context(BG)).messages as Message[];
            const execution = (await studio.harness.snapshot(TurnDoc, conversationId(run.conversation)!, BG))?.execution;
            return { helper: run.helper, task: run.task, instructions: execution?.instructions ?? null, answer: text(messages.findLast((message) => message.role === "assistant") ?? ({ content: "" } as Message)) };
          }),
        );
        const reply = (await (await studio.conversations.conversation(id)).context(BG)).messages.findLast((message) => message.role === "assistant");
        runs.push({ trial, caller, helpers: answers, reply: reply ? text(reply as Message) : null } as unknown as JsonObject);
        await writeFile(join(ROOT!, "helper-ab.json"), JSON.stringify(runs, null, 1));
      }
    }
  } finally {
    await studio.close();
  }
});
