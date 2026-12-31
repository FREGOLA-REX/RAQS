// Learning's extra runs (platform design §44.3 item 6, after RSI RSI v5.3): replays, probes and reruns are counted by
// day and by the study they serve, against a cap; what a study is expected to run comes from measured studies once
// there are enough.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Harness } from "@earendil-works/pi-durable";
import { DAILY_RUNS, LearningSpend, PRIOR_RUNS, SpendDoc } from "../src/learning/spend.ts";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { openStudio, say, scriptedModels, startEngine } from "./support.ts";

function stored() {
  const doc = { day: "", runs: 0, studies: {} as Record<string, { runs: number; at: number }> };
  const harness = { commit: async (body: (tx: { doc: () => Promise<typeof doc> }) => Promise<void>) => body({ doc: async () => doc }), snapshot: async () => doc } as unknown as Harness;
  return { doc, spend: new LearningSpend(harness) };
}

test("runs are counted by day and by study, and a check that would not fit in what is left does not start", async () => {
  const { doc, spend } = stored();
  for (let run = 0; run < DAILY_RUNS - 2; run++) await spend.ran(run < 4 ? "study-a" : undefined);
  assert.deepEqual(await spend.today(), { runs: DAILY_RUNS - 2, left: 2, cap: DAILY_RUNS, perStudy: PRIOR_RUNS, measured: 0 });
  assert.equal(doc.studies["study-a"]?.runs, 4, "the runs a study's replays and probes made are its own");
  assert.equal(await spend.fits(2), true);
  assert.equal(await spend.fits(3), false);
  doc.day = "2026-01-01";
  assert.equal((await spend.today()).left, DAILY_RUNS, "a new day starts with the whole cap");
  await spend.ran();
  assert.equal(doc.runs, 1);
});

test("what a study is expected to run is the measured mean once three studies are settled, the prior before", async () => {
  const { doc, spend } = stored();
  const settled = Date.now() - 7 * 3_600_000;
  doc.studies = { "study-a": { runs: 8, at: settled }, "study-b": { runs: 20, at: settled }, "study-c": { runs: 9, at: Date.now() } };
  assert.equal((await spend.today()).perStudy, PRIOR_RUNS, "a study still running is not measured yet");
  doc.studies["study-c"]!.at = settled;
  assert.deepEqual([(await spend.today()).perStudy, (await spend.today()).measured], [13, 3], "37 runs over 3 studies, rounded up");
});

test("paired owners reserve atomically, cannot borrow each other's runs, and retain actual spend after release", async () => {
  const fixture = await startEngine();
  const studio = await openStudio(fixture, scriptedModels(() => say("Unused.")), "paired-learning-spend");
  try {
    const spend = studio.spend;
    const winners = await Promise.all([spend.reserve("pair-a", 20, "study-a"), spend.reserve("pair-b", 20, "study-b")]);
    assert.equal(winners.filter(Boolean).length, 1);
    const key = winners[0] ? "pair-a" : "pair-b", study = winners[0] ? "study-a" : "study-b";
    assert.equal((await spend.today()).left, 10);
    assert.equal(await spend.reserve(key, 1, study), false);
    await assert.rejects(spend.ran("other-study", key), /budget_learning_reservation/);
    await spend.ran(study, key);
    for (let i = 0; i < 10; i++) await spend.ran();
    await assert.rejects(spend.ran(), /budget_learning_exhausted/);
    assert.deepEqual([(await spend.today()).runs, (await spend.today()).left], [11, 0]);
    await spend.release(key);
    assert.deepEqual([(await spend.today()).runs, (await spend.today()).left], [11, 19]);
    assert.equal((await studio.harness.snapshot(SpendDoc, BG))!.studies[study]!.runs, 1);
    assert.equal(await spend.reserve("expired", 19, study), true);
    await studio.harness.commit(async tx => { const doc = await tx.doc(SpendDoc); doc.day = "2000-01-01"; doc.reservations!.expired!.day = "2000-01-01"; }, BG);
    await assert.rejects(spend.ran(study, "expired"), /budget_learning_reservation/);
    assert.equal((await spend.today()).left, DAILY_RUNS);
    assert.equal(await spend.reserve("expired", 2, study), true);
    await spend.ran(study, "expired");
    assert.equal((await spend.today()).left, DAILY_RUNS - 2);
  } finally { await studio.close(); await fixture.close(); }
});
