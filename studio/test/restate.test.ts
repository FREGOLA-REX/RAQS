// A coordinator's routing restated in its homes at the user's request (platform design §55.2, step B): a learning
// study whose source is the routing itself, each entry quoted with its home, the routing cleared, decided together.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { ROOT } from "../src/agents/organization.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => { fixture = await startEngine(); });
after(async () => { await fixture.close(); });

const systemText = (messages: readonly Message[]) =>
  messages
    .filter((message) => message.role === "system")
    .map((message) => [typeof message.content === "string" ? message.content : "", ...Object.values(message.sections ?? {})].join("\n"))
    .join("\n");

const ENTRY = "Before a comparison, have the data checked and hand the coverage note along with the study.";

test("the user's request restates a coordinator's routing in its homes: every entry quoted, the routing cleared, a method entry in role terms", async () => {
  let refused = "";
  const models = scriptedModels(({ messages, last, text }) => {
    const brief = systemText(messages) + JSON.stringify(messages.filter((message) => message.role === "user"));
    if (!brief.includes("You run one learning study")) return say("Noted.");
    const organization = /organization@[0-9a-f]+/.exec(brief)?.[0];
    const entry = /memory-[0-9a-f]{12}-1/.exec(brief)?.[0];
    if (!organization || !entry) return say("No restatement brief.");
    const finding = (quote: string) => ({
      hypothesis: "The routing's procedure for comparisons is a method entry in role terms.",
      owner: "asset", asset_ids: ["organization", entry], status: "supported", intervention: "edit", predicts: { change: "The next work of this kind does what the change asks.", not_when: "Work of another kind." }, content: "routing",
      stage: "dispatch", layer: "group", node: ROOT, component: "proc", support_refs: [organization], quotes: [{ ref: organization, text: quote }],
      next_check: "A comparison has its data checked first.",
    });
    const walked = [{ stage: "dispatch", node: ROOT, given: "right", made: "wrong", ref: organization, note: "The routing names the procedure where a method entry should hold it." }];
    if (last.role === "user") return call("learning_diagnose", { findings: [finding("Before a comparison, have the data checked.")], walked });
    if (last.role === "toolResult" && last.toolName === "learning_diagnose" && last.isError) {
      refused = text;
      return call("learning_diagnose", { findings: [finding(ENTRY)], walked });
    }
    const diagnosis = /"artifact_id":"(art-[0-9a-f]+)"/.exec(JSON.stringify(messages.filter((message) => message.role === "toolResult" && message.toolName === "learning_diagnose" && !message.isError)))?.[1];
    if (last.role === "toolResult" && last.toolName === "learning_diagnose") {
      return call("organization_propose", { changes: [{ node: ROOT, routing: [{ op: "delete", entry: 1 }] }], evidence_refs: [organization], rationale: "Its one entry is a method entry now.", diagnosis_ref: diagnosis!, effect: "Comparisons still have their data checked first; the procedure is a method entry now." });
    }
    if (last.role === "toolResult" && last.toolName === "organization_propose") {
      return call("assets_propose", {
        asset_id: entry,
        asset: { kind: "memory_entry", name: "Data before a comparison", scope: "Before a comparison of signals or strategies", content: { text: "Before a comparison: have the data checked by the member that owns data checks, and hand its coverage note along with the study.", type: "method", requires: ["the member that owns data checks"], reader: { scope: "organization", owner: "" } } },
        evidence_refs: [organization], rationale: "The routing's procedure, in role terms.", diagnosis_ref: diagnosis!,
      });
    }
    if (last.role === "toolResult" && last.toolName === "assets_propose") {
      return call("study_finish", { summary: "Restated: one method entry, the routing cleared.", evidence: [diagnosis!], report: { verdict: "The routing's one entry is a method entry now.", findings: ["The procedure for comparisons is a method entry in role terms."], limitations: ["No recorded request read this routing, so nothing was replayed."], next_steps: [] } });
    }
    return say("Done.");
  });
  const studio = await openStudio(fixture, models, "restate", { switches: { group_learning: "on" } });
  try {
    const organization = await studio.engine.organization();
    await studio.engine.editOrganization({ nodes: { ...organization.tree.nodes, [ROOT]: { ...organization.tree.nodes[ROOT]!, routing: ENTRY } } }, organization.version, "Routing from before");
    assert.equal(await studio.curator.restate("agent-nobody"), undefined, "an agent with no routing has nothing to restate");
    const study = await studio.curator.restate(ROOT);
    assert.ok(study, "the user's request started a learning study");
    let proposals: Awaited<ReturnType<typeof studio.engine.proposals>> = [];
    for (let tries = 0; tries < 400; tries++) {
      proposals = (await studio.engine.proposals("draft")).filter((item) => item.source === study);
      if (proposals.length >= 2) break;
      await delay(50);
    }
    assert.match(refused, /give every entry of research-assistant's routing its home: quote 'Before a comparison, have the data checked and hand the coverage note/, "a quote that leaves part of an entry out does not account for it");
    const changed = proposals.find((item) => item.asset.kind === "organization");
    const method = proposals.find((item) => item.asset.kind === "memory_entry");
    assert.ok(changed && method, JSON.stringify(proposals.map((item) => item.asset.kind)));
    assert.equal((changed.asset.content as { nodes: Record<string, { routing?: string }> }).nodes[ROOT]!.routing ?? "", "", "the routing is cleared");
    assert.equal((method.asset.content as { type?: string }).type, "method");
    await studio.harness.waitForIdle(BG);
  } finally {
    await studio.close();
  }
});
