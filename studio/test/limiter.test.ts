// The providers' queue (§233): at most `size` tasks at once, in arrival order; a stopped request leaves the queue at once
// without running, and the ones behind it keep their order.

import assert from "node:assert/strict";
import { test } from "node:test";
import { Limiter } from "../src/models/limiter.ts";

const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
};

test("one slot runs tasks one at a time in arrival order", async () => {
  const limiter = new Limiter(1);
  const order: string[] = [];
  const first = gate();
  const runs = [
    limiter.run(async () => { order.push("a start"); await first.opened; order.push("a end"); }),
    limiter.run(async () => { order.push("b"); }),
    limiter.run(async () => { order.push("c"); }),
  ];
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ["a start"]);
  first.open();
  assert.deepEqual(await Promise.all(runs), [true, true, true]);
  assert.deepEqual(order, ["a start", "a end", "b", "c"]);
});

test("a request stopped while queued does not run and resolves false at once; the queue behind it keeps its order", async () => {
  const limiter = new Limiter(1);
  const order: string[] = [];
  const first = gate();
  const stop = new AbortController();
  const a = limiter.run(async () => { await first.opened; order.push("a"); });
  const b = limiter.run(async () => { order.push("b"); }, stop.signal);
  const c = limiter.run(async () => { order.push("c"); });
  stop.abort();
  assert.equal(await b, false, "resolved while a still holds the slot");
  assert.equal(order.length, 0);
  first.open();
  assert.deepEqual(await Promise.all([a, c]), [true, true]);
  assert.deepEqual(order, ["a", "c"]);
  // Already stopped: never queued, never run.
  assert.equal(await limiter.run(async () => { order.push("d"); }, AbortSignal.abort()), false);
  // A signal that aborts after its task was admitted changes nothing here: the task itself sees it.
  const late = new AbortController();
  assert.equal(await limiter.run(async () => { late.abort(); order.push("e"); }, late.signal), true);
  assert.deepEqual(order, ["a", "c", "e"]);
});

test("a task that throws frees its slot and the error reaches the caller", async () => {
  const limiter = new Limiter(1);
  await assert.rejects(limiter.run(async () => { throw new Error("boom"); }), /boom/);
  assert.equal(await limiter.run(async () => {}), true);
});
