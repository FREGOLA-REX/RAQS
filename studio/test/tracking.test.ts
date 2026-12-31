// Strategies followed in the background: a custom factor is computed again on newer data first, then newer days of the
// versions in use are measured, then each waiting next version whose comparison does not line up with the rules in
// force is measured again, then factors in use or pinned are followed since their evaluation, one at a time. Work that
// keeps failing stops being tried and says why until the user asks again.

import assert from "node:assert/strict";
import { test } from "node:test";
import { type EngineClient, EngineError, type ProposalItem } from "../src/engine/client.ts";
import { StrategyTracking } from "../src/strategies/tracking.ts";

function engine(state: { stale: boolean; proposals: { id: string; current: boolean }[]; failing?: boolean; recompute?: string[]; track?: string[] }) {
  const calls: string[] = [];
  let tracking: StrategyTracking | undefined;
  const fake = {
    factorsPending: async () => ({ recompute: state.recompute ?? [], track: state.track ?? [] }),
    recomputeFactor: async (id: string) => {
      calls.push(`recompute:${id}`);
      state.recompute = (state.recompute ?? []).filter((item) => item !== id);
      return {};
    },
    trackFactor: async (id: string) => {
      calls.push(`since:${id}`);
      state.track = (state.track ?? []).filter((item) => item !== id);
      return { since: [] };
    },
    strategiesTracking: async () => [{ strategy: "strategy-a", stale: state.stale }],
    trackStrategy: async (id: string) => {
      calls.push(`track:${id}`);
      state.stale = false;
      return {};
    },
    proposals: async () => state.proposals.map((item) => ({ id: item.id, comparison: { current: item.current } }) as unknown as ProposalItem),
    compareProposal: async (id: string) => {
      calls.push(`compare:${id}:${tracking?.comparing}`);
      if (state.failing) throw new EngineError("strategy_rules", "The strategy's data is too short to measure on", 422);
      state.proposals = state.proposals.map((item) => (item.id === id ? { ...item, current: true } : item));
      return {};
    },
  } as unknown as EngineClient;
  return { fake, calls, bind: (worker: StrategyTracking) => (tracking = worker) };
}

test("newer days of the version in use come first, then each waiting version is compared again", async () => {
  const state = { stale: true, proposals: [{ id: "p-old", current: false }, { id: "p-fresh", current: true }] };
  const { fake, calls, bind } = engine(state);
  const worker = bind(new StrategyTracking(fake));
  assert.equal(await worker.updateOnce(), true);
  assert.deepEqual(calls, ["track:strategy-a"], "the version in use is measured before any comparison");
  assert.equal(await worker.updateOnce(), true);
  assert.deepEqual(calls.slice(1), ["compare:p-old:p-old"], "the comparison under earlier rules is measured again, and the page can say so meanwhile");
  assert.equal(worker.comparing, undefined);
  assert.equal(await worker.updateOnce(), false, "a comparison under the rules in force is not measured again");
});

test("a comparison that keeps failing says why and is tried again only when asked", async () => {
  const state = { stale: false, proposals: [{ id: "p-old", current: false }], failing: true };
  const { fake, calls, bind } = engine(state);
  const worker = bind(new StrategyTracking(fake));
  for (let attempt = 0; attempt < 3; attempt++) assert.equal(await worker.updateOnce(), true);
  assert.equal(worker.comparisonFailure("p-old"), "The strategy's data is too short to measure on");
  assert.equal(await worker.updateOnce(), false, "no more attempts once they ran out");
  state.failing = false;
  worker.compare("p-old");
  assert.equal(worker.comparisonFailure("p-old"), undefined);
  assert.equal(await worker.updateOnce(), true);
  assert.equal(calls.length, 4);
  assert.equal(await worker.updateOnce(), false);
});

test("a custom factor is computed on newer data before the strategies, and factors in use are followed after them", async () => {
  const state = { stale: true, proposals: [{ id: "p-old", current: false }], recompute: ["factor-a"], track: ["factor-b"] };
  const { fake, calls, bind } = engine(state);
  const worker = bind(new StrategyTracking(fake));
  while (await worker.updateOnce());
  assert.deepEqual(calls, ["recompute:factor-a", "track:strategy-a", "compare:p-old:p-old", "since:factor-b"], "a strategy on factor data is measured on the factor's newer values");
});
