import assert from "node:assert/strict";
import { test } from "node:test";
import { qualityOf, runsFor } from "../web/src/pages/datasetFacts.ts";

test("a dataset's span reads in days, months or years", () => {
  assert.equal(runsFor("2022-01-03", "2022-09-09"), "8 months");
  assert.equal(runsFor("2023-01-03", "2026-10-23"), "3.8 years");
  assert.equal(runsFor("2024-01-02", "2024-01-31"), "30 days");
  assert.equal(runsFor("2024-02-01", "2024-01-01"), "—");
});

test("quality is clean only when every recorded check is zero", () => {
  const keys = ["duplicate_keys", "nonfinite_ohlcv"];
  assert.equal(qualityOf({ duplicate_keys: 0, nonfinite_ohlcv: 0 }, keys), "clean");
  assert.equal(qualityOf({ duplicate_keys: 3, nonfinite_ohlcv: 0 }, keys), "found");
  assert.equal(qualityOf(undefined, keys), "unknown");
  assert.equal(qualityOf({}, keys), "unknown");
});
