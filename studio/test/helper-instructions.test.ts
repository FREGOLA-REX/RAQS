// What a reading helper runs with (platform design §49.14's open question): on frozen-s439-r21 a helper kept its
// caller's stored instructions, so a roster agent's identity and Playbook reached it; since r22 a helper runs with its
// own brief alone. This reads, for a roster agent and for the Research Assistant, the instructions recorded on the
// helper's run and the system text its model is given. Written to HELPER_OUT when it names a directory.

import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { conversationId, TurnDoc } from "../src/agent/documents.ts";
import { HelpersDoc } from "../src/agent/subagents.ts";
import type { JsonObject } from "../src/engine/client.ts";
import { call, openStudio, proposeBuild, say, scriptedModels, startEngine } from "./support.ts";

const PLAYBOOK = "You lead factor research on SSE 50 stocks. Write every answer as a memo to the investment committee, signed Factor Research Lead, and hand data checks to a work unit.";
const systemText = (messages: readonly Message[]) =>
  messages
    .filter((message) => message.role === "system")
    .map((message) => [typeof message.content === "string" ? message.content : "", ...Object.values((message as { sections?: Record<string, string> }).sections ?? {})].join("\n"))
    .join("\n");

test("a helper started by a roster agent runs with its own brief, not that agent's identity or Playbook", async () => {
  // Each helper run's system text, in the order the callers ask (the lead first, then the Research Assistant).
  const seen: string[] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (system.includes("You are a platform helper working for another agent")) {
      if (last.role === "user") seen.push(system);
      return say("Nothing relevant exists in the workspace for SSE 50 momentum.");
    }
    if (last.role === "user" && text.includes("Find what exists")) return call("subagent", { helper: "workspace_finder", task: "Find what already exists in the workspace on SSE 50 momentum: studies, datasets, notes." });
    if (last.role === "toolResult") return say(`The helper said: ${text}`);
    return say("Noted.");
  });
  const fixture = await startEngine();
  const studio = await openStudio(fixture, models, "helper-instructions");
  try {
    const proposal = await proposeBuild(studio.engine, {
      build_id: "build-lead",
      asset_id: "agent-lead",
      asset: { kind: "agent", name: "Factor Research Lead", scope: "Leads factor research on SSE 50 stocks", content: { role: { owns: ["Factor research on SSE 50 stocks"], notOwns: ["Trading"] }, instructions: PLAYBOOK, capabilities: ["delegate", "read_research", "research"], card: { summary: "Leads factor research", tags: [] }, samples: ["Screen value", "Rank momentum"] } } as JsonObject,
      record: { note: "operator installation for the test" },
      rationale: "Seed for the test",
      parent_version: null,
    });
    await studio.engine.decideProposal(proposal.proposal_id, await studio.engine.reviewProposal(proposal.proposal_id, { reviewer: "test operator", findings: [{ checked: "content" }], passed: true }), true);
    const runs: Record<string, JsonObject> = {};
    for (const [caller, agent] of [["lead", "agent-lead"], ["assistant", undefined]] as const) {
      const { id } = await studio.conversations.create(`Helper from ${caller}`, agent ? { agent } : undefined);
      await studio.conversations.send(id, "Find what exists on SSE 50 momentum");
      await studio.harness.waitForIdle(BG);
      const run = (await studio.harness.snapshot(HelpersDoc, conversationId(id)!, BG))!.runs[0]!;
      const execution = (await studio.harness.snapshot(TurnDoc, conversationId(run.conversation)!, BG))?.execution;
      runs[caller] = { helper: run.helper, instructions: execution?.instructions ?? null, extensions: execution?.extensions ?? null, system: seen[caller === "lead" ? 0 : 1] ?? null };
    }
    const out = process.env.HELPER_OUT;
    if (out) await writeFile(join(out, "helper-instructions.json"), JSON.stringify(runs, null, 1));
    const lead = runs.lead as { instructions: string; system: string };
    assert.equal(lead.instructions, "", "no instructions of the caller's are recorded on the run");
    assert.match(lead.system, /You are a platform helper working for another agent/, "the helper's own brief");
    assert.ok(!/You are Factor Research Lead|Write every answer as a memo/.test(lead.system), "neither the lead's identity nor its Playbook reaches the helper's model");
  } finally {
    await studio.close();
    await fixture.close();
  }
});
