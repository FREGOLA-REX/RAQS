// Real EngineClient/Store/reader: the bounded view and source original keep one immutable identity.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startEngine } from "./support.ts";

test("native capture IPC retains a long original beyond the model-view size limit and reads it exactly", async () => {
  const fixture = await startEngine();
  const engine = fixture.engine.client;
  const source = 'Original source 📘 "quoted"\n'.repeat(30000) + "SOURCE_EXACT_END";
  const transcript = { node: "research-assistant", process: "…[earlier part omitted from this capture]…", answer: "Scoped answer.", _original: { process: source, answer: "Scoped answer.", boundaries: [{ entry: 1, conversation: "controlled-source", kind: "raqs.user" }] } };
  try {
    const ref = await engine.captureExperience({ conversation: "controlled-source", by: "controlled-host" }, transcript);
    const stored = await engine.experience(ref);
    assert.equal((stored.transcript._original as { process: string }).process, source);
    const page = await engine.call("artifact.read", { artifact_id: ref, section: "/transcript/_original/process", offset: Array.from(source).length - 50, max_chars: 12000 }, { kind: "workspace" }, "capture-exact-tail", {}) as { content: string; evidence_ref: string };
    assert.ok(page.content.endsWith("SOURCE_EXACT_END"));
    assert.equal(page.evidence_ref, `${ref}:/transcript/_original/process`);
    assert.equal((await engine.experience(ref)).transcript.process, transcript.process, "a source read never overwrites its bounded view");
    await assert.rejects(engine.captureExperience({}, { process: "x".repeat(600001) }), /experience_size/);
  } finally { await fixture.close(); }
});
