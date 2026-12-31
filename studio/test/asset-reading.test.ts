import assert from "node:assert/strict";
import { test } from "node:test";
import { textOf, versionToRead } from "../web/src/assets/content.ts";

const first = { version: "first", created: 100, text: "Original verified method" };
const later = { version: "later", created: 200, text: "A later method" };

test("a current version wins over older retirement history without rewriting the record", () => {
  const history = { active: "later", versions: [first, later], events: [{ kind: "retire", version: "first", at: 300 }] };
  const before = structuredClone(history);
  assert.equal(versionToRead(history), later);
  assert.deepEqual(history, before);
});

test("after rollback and retirement, reading follows the retirement receipt rather than a newer unused version", () => {
  const history = { active: null, versions: [later, first], events: [{ kind: "retire", version: "later", at: 250 }, { kind: "rollback", version: "first", at: 300 }, { kind: "retire", version: "first", at: 400 }] };
  assert.equal(versionToRead(history), first);
  assert.equal(history.active, null);
});

test("missing historical references fall back to a recorded version, independent of array order", () => {
  assert.equal(versionToRead({ active: null, versions: [later, first], events: [{ kind: "retire", version: "missing", at: 400 }] }), later);
  assert.equal(versionToRead({ active: null, versions: [], events: [] }), undefined);
});

test("a strategy's text says how its holdings are weighted and names a custom method, so versions compare line by line", () => {
  const method = "art-0123456789abcdef01234567";
  const text = textOf("strategy", { expression: "$close", extra_features: ["$volume"], top_k: 4, rebalance_every: 1, composition: { kind: "custom", method, lookback: 30, refit_every: 5 }, portfolio: { kind: "custom", method } });
  assert.match(text, new RegExp(`Combined by: a custom method written in the study \\(${method}\\)`));
  assert.match(text, new RegExp(`Holdings: the 4 names with the highest signal, weighted by a custom method written in the study \\(${method}\\), rebalanced every trading day`));
  assert.match(textOf("strategy", { expression: "$close", top_k: 3, rebalance_every: 1, portfolio: { kind: "min_variance" } }), /Holdings: the 3 names with the highest signal, weighted for minimum variance, rebalanced/);
  assert.match(textOf("strategy", { expression: "$close", top_k: 3, rebalance_every: 1 }), /Holdings: the 3 names with the highest signal, rebalanced every trading day/);
  const narrowed = textOf("strategy", { expression: "$close", top_k: 3, rebalance_every: 1, universe: { kind: "custom", method, lookback: 10 }, processing: [{ kind: "custom", method }] });
  assert.match(narrowed, new RegExp(`Stocks considered: those a custom method written in the study keeps each day \\(${method}\\), reading 10 sessions of bars`));
  assert.match(narrowed, new RegExp(`Processing: processed by a custom step written in the study \\(${method}\\)`));
});
