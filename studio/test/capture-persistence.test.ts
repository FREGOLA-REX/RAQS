// Controlled persistence faults test host checkpoints, not the quality of a semantic evaluator.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { before, after, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { TurnDoc } from "../src/agent/documents.ts";
import { CuratorDoc } from "../src/learning/curator.ts";
import { EngineError, type EngineClient } from "../src/engine/client.ts";
import { call, type Fixture, openStudio, recordLoss, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => { fixture = await startEngine(); });
after(async () => { await fixture.close(); });

test("an immutable capture retries a lost response with identical input and one stored artifact, while refusals do not retry", async () => {
  const client = fixture.engine.client, send = client.send.bind(client), inputs: string[] = [];
  let lost: string | undefined;
  const source = { root: "owned-capture-response", conversation: "owned" }, transcript = { node: "research-assistant", process: "Recorded supplied source.", answer: "Its verification remains unknown." };
  const db = new DatabaseSync(join(fixture.root, "research.sqlite"), { readOnly: true });
  const before = Number(db.prepare("SELECT count(*) AS n FROM artifacts").get()!.n);
  client.send = (async (method: Parameters<EngineClient["send"]>[0], path: string, body?: unknown, signal?: AbortSignal) => {
    const result = await send(method, path, body, signal);
    if (path === "/v1/experience") {
      inputs.push(JSON.stringify(body));
      if (inputs.length === 1) { lost = (result as { artifact_id: string }).artifact_id; transcript.answer = "A later caller edit must not replace the attempted original."; throw Object.assign(new Error("Controlled response loss after actual immutable commit"), { code: "ECONNRESET" }); }
    }
    return result;
  }) as typeof client.send;
  try {
    const ref = await client.captureExperience(source, transcript, []);
    assert.equal(ref, lost); assert.equal(inputs.length, 2); assert.equal(inputs[0], inputs[1]);
    assert.equal(Number(db.prepare("SELECT count(*) AS n FROM artifacts").get()!.n), before + 1);
    let refused = 0;
    client.send = (async () => { refused++; throw new EngineError("EPIPE", "Controlled explicit engine refusal, not a transport error", 422); }) as typeof client.send;
    await assert.rejects(client.captureExperience({}, {}, []), EngineError); assert.equal(refused, 1);
  } finally { client.send = send; db.close(); }
});

for (const mode of ["periodic_loss", "periodic_sample", "feedback"] as const) test(`a failed ${mode} capture retains the source checkpoint and records it once after recovery`, async () => {
  const bad = "The supplied draft was independently verified.", good = "Only the supplied draft is established.";
  const studio = await openStudio(fixture, scriptedModels(({ messages, last, text }) => {
    const system = messages.filter(m => m.role === "system").map(m => typeof m.content === "string" ? m.content : "").join("\n");
    if (system.includes("Say whether the message is feedback")) return call("record_feedback", { feedback: text.includes("wrong") ? "correction" : "none" });
    if (system.includes("You evaluate the loss of one request")) return recordLoss(mode === "periodic_sample" ? { defects: [], evidence: "model", reasons: "Controlled sound source for sample persistence.", went_well: true, focus: "" } : { defects: [{ component: "proc", severity: "minor", node: "research-assistant", layer: "member", what: "Verification was asserted without a recorded check.", mechanism: "The summary upgrades supplied status to verification.", quote: bad }], evidence: "model", reasons: "Controlled persistence payload; not evaluator-accuracy evidence.", focus: "Source qualification." });
    return say(last.role === "user" && text.includes("wrong") || mode === "periodic_sample" ? good : bad);
  }), `capture-pending-${mode}`, { switches: { turn_end_reading: "off" } });
  const capture = studio.engine.captureExperience.bind(studio.engine);
  try {
    const { id } = await studio.conversations.create("Capture persistence");
    await studio.conversations.send(id, "The supplied source is a draft; summarize its status."); await studio.harness.waitForIdle(BG);
    const parent = await studio.conversations.conversation(id);
    await studio.curator.checkOnce(); // Its first input is seen; no loss is paid for yet.
    if (mode === "feedback") { await studio.conversations.send(id, "That is wrong: do not call a supplied draft independently verified. Correct the summary."); await studio.harness.waitForIdle(BG); }
    const root = (await studio.harness.snapshot(TurnDoc, parent.id, BG))!.root;
    studio.engine.captureExperience = async () => { throw Object.assign(new Error("Controlled capture service unavailable"), { code: "EPIPE" }); };
    await assert.rejects(studio.curator.checkOnce(), /capture.*pending|captured.*pending/i);
    let state = (await studio.harness.snapshot(CuratorDoc, BG))!;
    assert.equal(state.judged?.[root], undefined); assert.equal(state.signals?.[root], undefined); assert.equal(state.samples?.[root], undefined);
    if (mode === "feedback") assert.equal(state.seen?.[root], undefined, "feedback completion cannot precede its required capture");
    else assert.ok(state.check?.queue.some(item => item.root === root), "the chosen original remains queued");
    studio.engine.captureExperience = capture;
    await studio.curator.checkOnce();
    state = (await studio.harness.snapshot(CuratorDoc, BG))!;
    assert.ok(state.judged?.[root]);
    if (mode === "periodic_sample") assert.ok(state.samples?.[root]); else assert.ok(state.signals?.[root]);
    assert.ok(!state.check?.queue.some(item => item.root === root));
    assert.equal(Object.values(state.signals ?? {}).filter(item => item.root === root).length, mode === "periodic_sample" ? 0 : 1);
  } finally { studio.engine.captureExperience = capture; await studio.close(); }
});
