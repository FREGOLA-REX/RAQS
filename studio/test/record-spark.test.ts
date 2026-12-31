import assert from "node:assert/strict";
import test from "node:test";
import { recordSpark, sparkLabel } from "../web/src/strategies/recordSpark.ts";

const record = [
  { date: "2023-01-03", strategy: 1, benchmark: 1 },
  { date: "2023-06-01", strategy: 0.9, benchmark: 1.05 },
  { date: "2024-03-12", strategy: 0.95, benchmark: 1 },
  { date: "2024-08-01", strategy: 1.2, benchmark: 1.1 },
  { date: "2026-10-23", strategy: 1.37, benchmark: 1.2 },
];

test("the record splits at the evidence cutoff: faint up to its last day, strong after, joined there", () => {
  const spark = recordSpark(record, "2024-03-12", 400, 80)!;
  assert.equal(spark.cut, 0.5);
  assert.equal(spark.seen.split("L").length, 3);
  assert.ok(spark.after.startsWith("M200.0,"));
  assert.equal(spark.after.split("L").length, 3);
  assert.ok(spark.area.endsWith("L400.0,80L200.0,80Z"));
  assert.equal(spark.benchmark.split("L").length, 5);
  assert.equal(spark.end.x, 1);
  assert.ok(spark.end.y > 0 && spark.end.y < 0.2, "the highest value sits near the top, inside the margin");
});

test("a cutoff outside the record draws it whole and strong", () => {
  for (const cutoff of [undefined, "2022-12-30", "2026-12-31"]) {
    const spark = recordSpark(record, cutoff)!;
    assert.equal(spark.cut, null);
    assert.equal(spark.seen, "");
    assert.ok(spark.after.startsWith("M0.0,"));
  }
});

test("a flat or too short record still draws, or draws nothing", () => {
  const flat = recordSpark([{ date: "2024-01-02", strategy: 1, benchmark: 1 }, { date: "2024-01-03", strategy: 1, benchmark: 1 }], undefined, 100, 50)!;
  assert.equal(flat.after, "M0.0,25.0L100.0,25.0");
  assert.equal(recordSpark([{ date: "2024-01-02", strategy: 1, benchmark: 1 }]), undefined);
  assert.equal(recordSpark([{ date: "2024-01-02", strategy: Number.NaN, benchmark: 1 }, { date: "2024-01-03", strategy: 1, benchmark: 1 }]), undefined);
});

test("the record in words says where both ended against their start", () => {
  assert.equal(sparkLabel(record), "Record: the strategy ended at 1.37× its start, the benchmark at 1.20×");
  assert.equal(sparkLabel([]), undefined);
});
