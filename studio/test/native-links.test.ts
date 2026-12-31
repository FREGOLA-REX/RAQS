import { test } from "node:test";
import assert from "node:assert/strict";
import type { MouseEvent } from "react";
import { pageLink } from "../web/src/router.ts";

function fixture(run: (calls: string[]) => void) {
  const oldLocation = Object.getOwnPropertyDescriptor(globalThis, "location"), oldHistory = Object.getOwnPropertyDescriptor(globalThis, "history");
  const calls: string[] = [];
  Object.defineProperty(globalThis, "location", { configurable: true, value: { pathname: "/", search: "" } });
  Object.defineProperty(globalThis, "history", { configurable: true, value: { pushState: (_state: unknown, _title: string, url: string) => calls.push(`push:${url}`), replaceState: (_state: unknown, _title: string, url: string) => calls.push(`replace:${url}`) } });
  try { run(calls); } finally {
    if (oldLocation) Object.defineProperty(globalThis, "location", oldLocation); else Reflect.deleteProperty(globalThis, "location");
    if (oldHistory) Object.defineProperty(globalThis, "history", oldHistory); else Reflect.deleteProperty(globalThis, "history");
  }
}
const click = (changes: Record<string, unknown> = {}) => {
  let prevented = false, stopped = false;
  return { event: { button: 0, preventDefault: () => { prevented = true; }, stopPropagation: () => { stopped = true; }, ...changes } as unknown as MouseEvent<HTMLElement>, prevented: () => prevented, stopped: () => stopped };
};

test("an object link has its canonical address and keeps the existing push or replace behavior", () => fixture(calls => {
  const normal = pageLink({ page: "factor", params: { id: "factor-e20ad8e59b6ae28a" } });
  assert.equal(normal.href, "/factors/factor-e20ad8e59b6ae28a");
  const first = click(); normal.onClick(first.event);
  assert.equal(first.prevented(), true); assert.equal(first.stopped(), true);
  const returning = pageLink({ page: "agents", params: {} }, true); returning.onClick(click().event);
  assert.deepEqual(calls, ["push:/factors/factor-e20ad8e59b6ae28a", "replace:/agents"]);
}));

test("modified and middle clicks keep native browser handling without activating a containing row", () => fixture(calls => {
  const link = pageLink({ page: "note", params: { path: "library/source records.csv" } });
  assert.equal(link.href, "/notes?path=library%2Fsource+records.csv");
  for (const modifiers of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
    const event = click(modifiers); link.onClick(event.event);
    assert.equal(event.prevented(), false); assert.equal(event.stopped(), true);
  }
  assert.deepEqual(calls, []);
}));

test("an exact proposal link keeps its reading fragment in native and in-app navigation", () => fixture(calls => {
  const link = pageLink({ page: "agents", params: { tab: "skills" } }, false, "proposal:revision / 2");
  assert.equal(link.href, "/agents?tab=skills#proposal%3Arevision%20%2F%202");
  const modified = click({ metaKey: true }); link.onClick(modified.event);
  assert.equal(modified.prevented(), false);
  assert.deepEqual(calls, []);
  const normal = click(); link.onClick(normal.event);
  assert.equal(normal.prevented(), true);
  assert.deepEqual(calls, ["push:/agents?tab=skills#proposal%3Arevision%20%2F%202"]);
}));
