import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { conversationId } from "../src/agent/documents.ts";
import { call, openStudio, PROJECT, PYTHON, say, scriptedModels, startEngine } from "./support.ts";

test("submitting prose keeps an ordinary artifact as source evidence, never a backtested ranking attachment", async () => {
  const fixture = await startEngine();
  const source = execFileSync(PYTHON, ['-c', "from pathlib import Path;import sys;from raqs.store import Store;s=Store(Path(sys.argv[1]));print(s.put({'title':'Synthetic source requirement','text':'This is source evidence, not an executed packet or market check.'},kind='operator_requirement',scope='shared'));s.close()", fixture.root], { cwd: PROJECT, encoding: 'utf8' }).trim();
  const missing = `art-${"0".repeat(24)}`;
  let receipt = '';
  let refused = '';
  const studio = await openStudio(fixture, scriptedModels(({ last, text }) => {
    if (last.role === "user") return call("artifact_read", { artifact_id: missing, section: "text" });
    if (last.role === "toolResult" && last.toolName === "artifact_read" && last.isError) return call("artifact_read", { artifact_id: source, section: "text" });
    if (last.role === "toolResult" && last.toolName === "artifact_read") return call("write", { path: "notes/source-review.md", content: `# Synthetic source review\nThe source ${source} describes a requirement, not a completed check.\n` });
    if (last.role === "toolResult" && last.toolName === "write") return call("output_submit", { title: "Synthetic source review", file: "notes/source-review.md", attach: [missing] });
    if (last.role === "toolResult" && last.toolName === "output_submit" && last.isError) {
      refused = text;
      return call("output_submit", { title: "Synthetic source review", file: "notes/source-review.md", attach: [source] });
    }
    if (last.role === "toolResult" && last.toolName === "output_submit") receipt = text;
    return say("Source review delivered, with no performed packet or market check.");
  }), "output-source-identity");
  try {
    const parent = await studio.conversations.create();
    await studio.conversations.send(parent.id, "Read the synthetic source and deliver its limited scope.");
    await studio.harness.waitForIdle(BG);
    await studio.extensions.outputs.flush(conversationId(parent.id)!);
    const outputs = await studio.engine.outputs({ conversation: parent.id });
    assert.equal(outputs.total, 1);
    const output = await studio.engine.output(outputs.outputs[0]!.id);
    assert.ok(!output.labels.includes("backtested"));
    assert.equal(output.attachments.length, 0);
    assert.ok(output.evidence.includes(source), "actual source reading stays in the existing Used relation");
    assert.ok(!output.evidence.includes(missing), "a failed read cannot establish source use");
    assert.match(refused, /is not this conversation's/, "only artifacts it actually read or produced may be submitted");
    assert.match(receipt, /not_attached/);
    const described = await studio.engine.outputAttachment(`comparison:${source}`);
    assert.equal(described.missing, true);
    assert.equal(described.reason, "not_a_cohort_comparison");
    assert.ok(!described.title.includes("Ranking of"));
  } finally { await studio.close(); await fixture.close(); }
});
