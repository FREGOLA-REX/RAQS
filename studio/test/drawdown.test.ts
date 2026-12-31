// The shaded deepest drawdown comes from the engine's drawdown record (platform design §145).
import assert from "node:assert/strict";
import { test } from "node:test";
import { deepestDrawdown, drawdownNote } from "../web/src/ui/drawdown.ts";

const row = (date: string, drawdown: number) => ({ date, drawdown });

test("the deepest drawdown runs from the last peak before it to its bottom", () => {
  const series = [row("d1", 0), row("d2", -0.01), row("d3", 0), row("d4", -0.02), row("d5", -0.058), row("d6", -0.03), row("d7", 0)];
  assert.deepEqual(deepestDrawdown(series), { from: "d3", to: "d5", depth: -0.058 });
  assert.equal(drawdownNote(deepestDrawdown(series)), "shaded: deepest drawdown, d3 to d5");
});

test("a drawdown from the first day starts there; no loss shades nothing", () => {
  assert.deepEqual(deepestDrawdown([row("d1", -0.01), row("d2", -0.03), row("d3", -0.02)]), { from: "d1", to: "d2", depth: -0.03 });
  assert.equal(deepestDrawdown([row("d1", 0), row("d2", 0)]), undefined);
  assert.equal(drawdownNote(undefined), undefined);
});
