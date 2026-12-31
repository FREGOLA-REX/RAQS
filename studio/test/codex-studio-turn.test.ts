// A conversation turn through the Codex provider in a running Studio (platform design §185), against the stand-in CLI:
// with codex_streaming on, the reply reaches the conversation's events as it is written (message updates before its
// end) and is recorded whole; off, it goes through exec and arrives at the end. The provider's own tests drive it alone;
// this one walks it inside the harness, as the page sees it.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { type AgentEvent, watchEvents } from "@earendil-works/pi-durable";
import { conversationId } from "../src/agent/documents.ts";
import { codexProvider } from "../src/models/codex.ts";
import { Studio } from "../src/studio.ts";
import { installCodexStandIn } from "./codex-stand-in.ts";
import { type Fixture, PROFILE, PROJECT, PYTHON, QUIET_SWITCHES, startEngine } from "./support.ts";

let fixture: Fixture;
let directory: string;
before(async () => {
  fixture = await startEngine();
  directory = await mkdtemp(join(tmpdir(), "raqs-codex-turn-"));
  process.env.CODEX_RECORD = join(directory, "record");
  process.env.CODEX_HOME = directory;
  process.env.CODEX_DELTA_MS = "15";
  const { writeFile } = await import("node:fs/promises");
  await writeFile(join(directory, "auth.json"), "{}");
});
after(async () => {
  await fixture.close();
  await rm(directory, { recursive: true, force: true });
});

const ANSWER = "The workspace holds two datasets. SSE 50 has 79 stocks of real daily bars from 2023-01-03 to 2026-10-23, and the simulated market has 40 stocks over 2022. The momentum strategy's record runs on SSE 50; the simulated one is for trying methods without real-market claims, and its results are labelled simulated wherever they appear.";

for (const streaming of ["on", "off"] as const) {
  test(`a Studio turn through the Codex provider, codex_streaming ${streaming}`, async () => {
    process.env.CODEX_MODE = "ok";
    process.env.CODEX_REPLY = JSON.stringify({ message: ANSWER, tool_calls: [] });
    const models = createModels();
    models.setProvider(codexProvider(await installCodexStandIn(directory)));
    // As openStudio opens one, with the Codex provider as the model instead of the scripted one.
    const studio = await Studio.open({
      switches: { ...QUIET_SWITCHES, codex_streaming: streaming, turn_end_reading: "off" },
      projectDir: PROJECT, root: join(fixture.root, `codex-turn-${streaming}`), python: PYTHON, profile: PROFILE,
      credentials: join(fixture.root, "credentials.json"), model: { provider: "codex", modelId: "gpt-5-pro", thinking: "high" },
      models, engine: fixture.engine.client,
    });
    try {
      const { id } = await studio.conversations.create("Datasets", { autoTitle: false });
      const watch = await watchEvents(studio.harness, conversationId(id)!, BG);
      const seen: AgentEvent[] = [];
      watch.start(async (events) => { seen.push(...events); });
      await studio.conversations.send(id, "Which datasets are there?");
      await studio.harness.waitForIdle(BG);
      await watch.stop();
      const types = seen.map((event) => event.type);
      const end = seen.findLast((event): event is Extract<AgentEvent, { type: "message_end" }> => event.type === "message_end" && (event as { entry?: { kind?: string } }).entry?.kind === "pi.assistant");
      const recorded = (end?.entry as { model?: { role: string; content: { type: string; text?: string }[] }[] } | undefined)?.model?.find((message) => message.role === "assistant")?.content.find((part) => part.type === "text")?.text;
      assert.equal(recorded, ANSWER, "the whole reply is recorded");
      const start = types.lastIndexOf("message_start");
      const updates = types.slice(start).filter((type) => type === "message_update").length;
      if (streaming === "on") {
        assert.ok(start >= 0 && updates >= 2, `the reply reached the page as it was written: ${updates} updates`);
        await assert.rejects(import("node:fs/promises").then((fs) => fs.readFile(`${process.env.CODEX_RECORD}.exec`)), "nothing ran through exec");
      } else {
        assert.ok(updates <= 1, `through exec the reply arrives at its end: ${updates} updates`);
      }
    } finally {
      await studio.close();
      const { rm: remove } = await import("node:fs/promises");
      await remove(`${process.env.CODEX_RECORD}.exec`, { force: true });
    }
  });
}
