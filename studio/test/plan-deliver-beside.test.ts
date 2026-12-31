// A plan step is not delivered beside a call that failed in the same message (platform design §132): the delivery was
// made without seeing the failure, and what the failed call was for may be what the step delivers. On the §131
// real-model path a step was delivered beside a refused output_submit and the plan read done before the note existed.
// Partial stays open beside a failure, and the next message may deliver.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { conversationId } from "../src/agent/documents.ts";
import { PlanDoc } from "../src/agent/plan.ts";
import { call, calls, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

test("a step is not delivered beside a failed call; partial is, and the next message delivers", async () => {
  const delivered: string[] = [];
  const models = scriptedModels(({ messages, last }) => {
    if (last.role === "user") return call("plan_set", { goal: "Write and check a note", steps: [{ id: "note", title: "Write the note" }, { id: "check", title: "Check the note" }] });
    if (last.role === "toolResult" && last.toolName === "plan_set") return call("write", { path: "notes/n.md", content: "# Note\nMomentum first.\n" });
    if (last.role === "toolResult" && last.toolName === "write") {
      return calls(
        ["read", { path: "notes/missing.md" }],
        ["plan_deliver", { step: "note", status: "delivered", summary: "Written and submitted.", evidence: ["notes/n.md"] }],
        ["plan_deliver", { step: "check", status: "partial", summary: "Not checked yet: the read failed.", evidence: ["notes/n.md"] }],
        ["plan_deliver", { step: "ghost", status: "delivered", summary: "A step that is not in the plan.", evidence: ["notes/n.md"] }],
      );
    }
    if (last.role === "toolResult" && last.toolName === "plan_deliver") {
      const results = messages.slice(messages.findLastIndex((message) => message.role === "assistant") + 1);
      for (const result of results) if (result.role === "toolResult" && result.toolName === "plan_deliver") delivered.push(result.isError ? `refused: ${result.content.map((part) => (part.type === "text" ? part.text : "")).join("")}` : "recorded");
      if (delivered.length === 3) return call("plan_deliver", { step: "note", status: "delivered", summary: "Written; the failed read was of another file.", evidence: ["notes/n.md"] });
      return say("Done.");
    }
    return say("Done.");
  });
  const studio = await openStudio(fixture, models, "plan-deliver-beside");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Write a short note and check it");
    await studio.harness.waitForIdle(BG);
    assert.match(delivered[0] ?? "", /^refused: [\s\S]*blocked: read failed in this same message, so this step is not recorded as delivered/, delivered.join("\n"));
    assert.doesNotMatch(delivered[0] ?? "", /plan_deliver failed/, "another step's refused delivery is not counted against this one");
    assert.equal(delivered[1], "recorded", "partial beside the failure is recorded");
    assert.match(delivered[2] ?? "", /^refused: /, "the unknown step is refused for its own reason");
    assert.equal(delivered[3], "recorded", "the next message delivers the step");
    const plan = (await studio.harness.snapshot(PlanDoc, conversationId(id)!, BG))!.plans.p1!;
    assert.deepEqual(plan.steps.map((step) => [step.id, step.status]), [["note", "delivered"], ["check", "partial"]]);
  } finally {
    await studio.close();
  }
});
