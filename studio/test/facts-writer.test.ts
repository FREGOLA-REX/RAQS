// What the work facts writer sends (platform design §30): a private trial's work never enters the record, and a site's
// accounting owner (`budgetRoot`) is not a fact field, so a trial beside real work can no longer make the engine refuse
// the whole batch, real conversations' facts with it (cf on §305's L2).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { EngineClient } from "../src/engine/client.ts";
import { type WorkFact, WorkFactsWriter } from "../src/agent/facts.ts";

test("a trial's facts are not recorded, and no fact carries its site's accounting owner", async () => {
  const sent: WorkFact[][] = [];
  const writer = new WorkFactsWriter({ recordWorkFacts: async (facts: WorkFact[]) => { sent.push(facts); } } as unknown as EngineClient);
  const site = { root: "2/r1", user_conversation: "2", conversation: "9", node: "research-assistant" };
  writer.record(
    { ...site, kind: "loaded", asset_id: "skill-a", version: "v1" },
    { ...site, root: "7/r3", conversation: "41", budgetRoot: "12/replay", trial: true, kind: "dispatched", detail: { unit: "u1" } },
    { ...site, conversation: "10", budgetRoot: "2/r1", kind: "returned", detail: { unit: "u2" } },
  );
  writer.record({ ...site, trial: true, kind: "read" });
  await writer.flush();
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], [
    { ...site, kind: "loaded", asset_id: "skill-a", version: "v1" },
    { ...site, conversation: "10", kind: "returned", detail: { unit: "u2" } },
  ], "the trial's facts are dropped, and the rest go without budgetRoot");
});
