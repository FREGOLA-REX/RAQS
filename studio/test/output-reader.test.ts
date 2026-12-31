// Ordinary reading must expose actual body evidence rather than silently returning an overview (§86.1).
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { conversationId } from "../src/agent/documents.ts";
import type { WorkFact } from "../src/agent/facts.ts";
import { RESULT_BUDGET } from "../src/agent/budget.ts";
import { call, openStudio, say, scopeOf, scriptedModels, startEngine } from "./support.ts";

test("an ordinary output_read returns the actual first body page needed for later conclusions", async () => {
  const fixture = await startEngine();
  const body = "# Controlled prior result\n\nThe summary reports a net result.\n\n## Turnover definition\nCumulative buy-plus-sell turnover was 538.61% of equity. This is not annualized.\n";
  let target = "", read = "", selector: Record<string, unknown> = {};
  const models = scriptedModels(({ last, text }) => {
    if (last.role === "user" && text === "Produce the controlled result") return call("write", { path: "notes/result.md", content: body });
    if (last.role === "toolResult" && last.toolName === "write") return call("output_submit", { title: "Controlled prior result", file: "notes/result.md" });
    if (last.role === "toolResult" && last.toolName === "output_submit") { assert.equal(last.isError, false, text); return say("Delivered."); }
    if (last.role === "user") return call("output_read", { id: target, ...selector });
    if (last.role === "toolResult" && last.toolName === "output_read") { read = text; return say(last.isError ? "The changed body was refused." : "Read the prior result."); }
    return say("Delivered.");
  });
  const studio = await openStudio(fixture, models, "output-body-reader");
  try {
    const source = await studio.conversations.create();
    await studio.conversations.send(source.id, "Produce the controlled result");
    await studio.harness.waitForIdle(BG);
    await studio.extensions.outputs.flush(conversationId(source.id)!);
    target = (await studio.engine.outputs({ conversation: source.id })).outputs[0]!.id;
    const facts: WorkFact[] = [];
    const record = studio.extensions.facts.record.bind(studio.extensions.facts);
    studio.extensions.facts.record = (...items: WorkFact[]) => { facts.push(...items); record(...items); };
    const build = await studio.conversations.createForge("Inspect saved input before building");
    const builder = await studio.conversations.conversation(build.id);
    const earlier = await builder.agent(BG);
    await builder.configure({ extensions: earlier.extensions.filter((extension) => extension.name !== "outputs") }, BG);
    await studio.conversations.refreshAgent(build.id);
    const tools = scopeOf(await builder.agent(BG));
    assert.ok(tools.includes("output_read") && tools.includes("output_find"));
    assert.ok(!tools.includes("output_submit") && !tools.includes("write"), "reading inputs does not grant the Builder file publication");
    await studio.conversations.send(build.id, "Read the delivered original before selecting a realistic trial");
    await studio.harness.waitForIdle(BG);
    const prepared = JSON.parse(read);
    assert.equal(prepared.text, body); assert.match(prepared.body_sha256, /^[a-f0-9]{64}$/);
    await studio.extensions.outputs.flush(builder.id);
    assert.equal((await studio.engine.outputs({ conversation: build.id })).outputs.length, 0);
    const later = await studio.conversations.create();
    await studio.conversations.send(later.id, "Read the prior result and check whether turnover is stated");
    await studio.harness.waitForIdle(BG);
    const result = JSON.parse(read);
    assert.equal(result.text, body, "a normal read must not leave available substantive text behind an overview-only default");
    assert.equal(result.offset, 0);
    assert.equal(result.next_offset, null);
    assert.equal(result.representation, "body_text");
    assert.match(result.body_sha256, /^[0-9a-f]{64}$/);
    assert.ok(facts.some(fact => fact.kind === "read" && fact.detail?.output === target && fact.detail?.returned_chars === body.length));
    const before = facts.filter(fact => fact.kind === "read" && fact.detail?.output === target).length;
    selector = { section: "overview" };
    await studio.conversations.send(later.id, "Show only its overview");
    await studio.harness.waitForIdle(BG);
    assert.equal(JSON.parse(read).text, undefined);
    assert.equal(facts.filter(fact => fact.kind === "read" && fact.detail?.output === target).length, before, "overview is navigation, not substantive consumption");
    assert.ok(facts.some(fact => fact.kind === "listed" && fact.detail?.output === target));
    selector = { keyword: "538.61%", context: 1, body_sha256: result.body_sha256 };
    await studio.conversations.send(later.id, "Find the turnover definition in the original");
    await studio.harness.waitForIdle(BG);
    const found = JSON.parse(read);
    assert.equal(found.total_matches, 1);
    assert.match(found.hits[0].text, /not annualized/);
    selector = { from_line: 5, to_line: 6, body_sha256: result.body_sha256 };
    await studio.conversations.send(later.id, "Read its turnover lines");
    await studio.harness.waitForIdle(BG);
    assert.match(JSON.parse(read).text, /538\.61%/);
    const output = await studio.engine.output(target);
    studio.files.put(output.body!, studio.files.store(body.replace("538.61%", "600.00%")));
    selector = { offset: 0, body_sha256: result.body_sha256 };
    await studio.conversations.send(later.id, "Continue on the exact earlier body");
    await studio.harness.waitForIdle(BG);
    assert.match(read, /body changed since the preceding read/);
    const long = "# Original long result\n" + "JSON data \\\"quoted\\\" and context.\n".repeat(1800) + "\n## Final definition\nExact tail remains recoverable.\n";
    studio.files.put(output.body!, studio.files.store(long));
    selector = { offset: 0, limit: 20000 };
    await studio.conversations.send(later.id, "Read the current long original");
    await studio.harness.waitForIdle(BG);
    const first = JSON.parse(read);
    assert.ok(read.length <= RESULT_BUDGET && first.next_offset > 0);
    assert.equal(first.text, long.slice(0, first.next_offset));
    let recovered = first.text;
    let next = first.next_offset;
    while (next !== null) {
      selector = { offset: next, limit: 20000, body_sha256: first.body_sha256 };
      await studio.conversations.send(later.id, "Continue the same original page");
      await studio.harness.waitForIdle(BG);
      const page = JSON.parse(read);
      assert.ok(read.length <= RESULT_BUDGET && (page.next_offset === null || page.next_offset > next));
      recovered += page.text;
      next = page.next_offset;
    }
    assert.equal(recovered, long, "serialized pages reconstruct the whole unchanged original without gaps or overlaps");
    selector = { keyword: "Exact tail", body_sha256: first.body_sha256 };
    await studio.conversations.send(later.id, "Find the final original definition");
    await studio.harness.waitForIdle(BG);
    assert.match(JSON.parse(read).hits[0].text, /remains recoverable/);
  } finally {
    await studio.close();
    await fixture.close();
  }
});
