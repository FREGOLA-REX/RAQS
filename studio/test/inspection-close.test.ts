import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Studio } from "../src/studio.ts";
import { call, PROFILE, PROJECT, PYTHON, QUIET_SWITCHES, say, scriptedModels } from "./support.ts";

test("shutdown cancels and drains a private inspection before its budget ledger closes", async () => {
  const root = await mkdtemp(join(tmpdir(), "raqs-inspection-close-"));
  const started = Promise.withResolvers<void>();
  const held = Promise.withResolvers<ReturnType<typeof call>>();
  let aborted = false, accountingAvailable = false, finished = false;
  const models = scriptedModels(() => say("The requested document has been read."));
  const original = models.completeSimple.bind(models);
  let studio: Studio | undefined;
  let finishing: Promise<void> | undefined;
  const finish = (check: boolean) => finishing ??= (async () => {
    if (check) {
      await delay(40); // A provider's settlement can lag its cancellation acknowledgment.
      accountingAvailable = Boolean(await studio!.engine.modelBudgetStatus());
    }
    held.resolve(call("record_turn_end", { ended: "stopped_early", why: "controlled shutdown result" }));
    finished = true;
  })();
  models.completeSimple = async (model, context, options) => {
    if (context.systemPrompt?.includes("ended its turn in a research conversation")) {
      options?.signal?.addEventListener("abort", () => { aborted = true; void finish(true); }, { once: true });
      started.resolve();
      return held.promise;
    }
    return original(model, context, options);
  };
  try {
    studio = await Studio.open({ projectDir: PROJECT, root, python: PYTHON, profile: PROFILE, credentials: join(root, "credentials.json"), models, model: { provider: "faux", modelId: "faux-1", thinking: "off" }, switches: QUIET_SWITCHES });
    const conversation = await studio.conversations.create("Read a document");
    await studio.conversations.send(conversation.id, "Read this document and return the result");
    await Promise.race([started.promise, delay(5_000, undefined, { ref: false }).then(() => assert.fail("inspection did not start"))]);
    await studio.close();
    assert.equal(aborted, true, "shutdown must cancel the private model call, not leave it past engine close");
    assert.equal(finished, true, "shutdown must await the private task's settlement");
    assert.equal(accountingAvailable, true, "settlement must use the same still-open budget ledger");
  } finally {
    await finish(false);
    if (!finished) await finishing;
    await rm(root, { recursive: true, force: true });
  }
  void BG;
});
