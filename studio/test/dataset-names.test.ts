// One dataset, one name: the pages and the gateway's evidence labels read it from the same function (§175 follow-up).
import assert from "node:assert/strict";
import { test } from "node:test";
import { datasetName } from "../src/shared/names.ts";

test("a dataset is named by what it holds, its bars and how far it runs, never its id", () => {
  assert.equal(datasetName({ kind: "simulated", name: "synthetic-pit-research-market" }, "2022-09-09"), "Simulated market · daily · to 2022-09-09");
  assert.equal(datasetName({ kind: "public", index: "sz50" }, "2026-10-23T00:00:00"), "SSE 50 · daily · to 2026-10-23");
  assert.equal(datasetName({ kind: "public", clock: { timeframe: "minute", compression: 5 } }), "A-share market · 5-minute");
  assert.equal(datasetName({ kind: "imported", derived: { field: "mom20" } }, "2024-01-02"), "Imported data · daily · to 2024-01-02 + factor mom20");
  assert.equal(datasetName(undefined), "Imported data · daily");
});
