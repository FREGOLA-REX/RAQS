// Measured intervals share one scale centred on zero (platform design §149).
import assert from "node:assert/strict";
import { test } from "node:test";
import { along, intervalScale } from "../web/src/ui/interval.ts";

test("the scale holds the widest interval, rounded to a readable step", () => {
  assert.equal(intervalScale([{ value: 0.053, lower: -0.033, upper: 0.139 }, { value: -0.052, lower: -0.102, upper: -0.003 }]), 0.15);
  assert.equal(intervalScale([{ value: 0.001, lower: -0.036, upper: 0.037 }]), 0.05);
  assert.equal(intervalScale([{ value: 0.2, lower: 0.1, upper: 0.31 }]), 0.4);
});

test("zero is the middle and values stay on the track", () => {
  assert.equal(along(0, 0.15, 140), 70);
  assert.equal(along(0.15, 0.15, 140), 140);
  assert.equal(along(-0.3, 0.15, 140), 0);
});
