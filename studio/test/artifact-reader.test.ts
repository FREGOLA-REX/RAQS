import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { call, openStudio, PROJECT, PYTHON, say, scriptedModels, startEngine } from "./support.ts";
import { factSite } from "../src/agent/work.ts";
import { conversationId } from "../src/agent/documents.ts";
import { LEDGER } from "../src/agent/compaction.ts";

test("exact artifact pages reach the model through the real engine and Studio without a second cut", async () => {
  const fixture = await startEngine();
  try {
    const original = { ...Object.fromEntries(Array.from({ length: 1800 }, (_, index) => [`field-${index}`, index])), body: 'Quoted "source"\\\n😀\u0001'.repeat(5000) + "The exact final passage." };
    // Operator-owned synthetic fixture setup, before any measured call. Reads below use the public tool, not this writer.
    const input = join(fixture.root, "reader-original.json");
    writeFileSync(input, JSON.stringify(original));
    const ref = execFileSync(PYTHON, ["-c", "import json,sys; from pathlib import Path; from raqs.store import Store; store=Store(Path(sys.argv[1])); print(store.put(json.loads(Path(sys.argv[2]).read_text()),kind='reader_contract',scope='shared')); store.close()", fixture.root, input], { cwd: PROJECT, encoding: "utf8", timeout: 30_000 }).trim();
    let phase: "text" | "json" = "text", text = "", raw = "", pages = 0, complete = false, scriptError: unknown;
    const ranges: { phase: string; offset: number; next: number | null }[] = [];
    const request = (offset = 0) => call("artifact_read", { artifact_id: ref, section: phase === "text" ? "body" : "all", representation: phase === "text" ? "structured" : "json_text", offset });
    let summaries = 0;
    const models = scriptedModels(({ messages, last, text: output }) => {
      if (messages.some(message => message.role === "system" && typeof message.content === "string" && message.content.startsWith(LEDGER))) {
        summaries++;
        return say(`Continue exact reading of synthetic artifact ${ref}; phase ${phase}; last returned range ${JSON.stringify(ranges.at(-1))}. No numerical study has started.`);
      }
      try {
        if (last.role === "user") return request();
        assert.equal(last.role, "toolResult");
        assert.equal(last.toolName, "artifact_read");
        assert.ok(!last.isError, output);
        assert.ok(output.length <= 14000 && !output.includes('"_shortened"'), "the engine page survives the model-facing fitter whole");
        const page = JSON.parse(output);
        ranges.push({ phase, offset: page.offset, next: page.next_offset });
        assert.equal(page.artifact_id, ref);
        assert.equal(page.returned_chars, Array.from(page.content).length, "the caller follows the owner's character cursor, including non-BMP characters");
        pages++;
        if (phase === "text") text += page.content; else raw += page.content;
        if (page.next_offset !== null) return request(page.next_offset);
        if (phase === "text") { phase = "json"; return request(); }
        complete = true;
        return say("Recovered the exact original text and JSON.");
      } catch (error) { scriptError = error; throw error; }
    });
    // This long read crosses the test model's actual context limit. Its summary is a different model responsibility,
    // not another artifact-read request. Keep the fixture's real cursor; do not reduce the source to avoid compaction.
    const studio = await openStudio(fixture, models, "artifact-pages");
    try {
      studio.settings.setModelLimits({});
      const conversation = await studio.conversations.create("Exact artifact recovery", { autoTitle: false });
      await studio.conversations.send(conversation.id, "Read the fixture through its exact original pages.");
      await studio.harness.waitForIdle(BG);
      assert.equal(scriptError, undefined);
      const messages = (await (await studio.conversations.conversation(conversation.id)).context(BG)).messages;
      assert.ok(complete, JSON.stringify({ pages, ranges, last: messages.slice(-2).map(message => ({ role: message.role, ...(message.role === "assistant" ? { error: message.errorMessage, stop: message.stopReason } : {}) })) }));
      assert.equal(text, original.body);
      assert.deepEqual(JSON.parse(raw), original);
      assert.ok(pages > 10);
      assert.ok(summaries > 0, "exact recovery remains valid across actual context compaction");
      const site = await factSite(studio.harness, conversationId(conversation.id)!, BG);
      assert.ok((await studio.engine.modelBudgetStatus(site.root)).calls > pages + summaries, "actual compaction and native generations keep the source request allowance");
      const overview = await studio.engine.call("workspace.overview", {}, { kind: "workspace" }, "reader-final-overview", { fixture: true }) as { studies_total: number };
      assert.equal(overview.studies_total, 0, "read recovery starts no numerical study");
    } finally { await studio.close(); }
  } finally { await fixture.close(); }
});
