import assert from "node:assert/strict";
import { test } from "node:test";
import { moduleAddress, moduleReader } from "../web/src/ui/modules.ts";

function documentWith(addresses: Record<string, unknown> | null) {
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const originalLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "document", { configurable: true, value: { getElementById: () => addresses === null ? null : { textContent: JSON.stringify(addresses) } } });
  Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("http://127.0.0.1:8895/agents") });
  return () => {
    if (originalDocument) Object.defineProperty(globalThis, "document", originalDocument); else Reflect.deleteProperty(globalThis, "document");
    if (originalLocation) Object.defineProperty(globalThis, "location", originalLocation); else Reflect.deleteProperty(globalThis, "location");
  };
}

test("module retry keeps the document's exact asset and cannot mutate its saved address", () => {
  const restore = documentWith({ AgentPages: "/assets/AgentPages-original.js", chartRuntime: "/assets/chartRuntime-original.js" });
  try {
    const retry = moduleAddress("AgentPages");
    retry.searchParams.set("view-retry", "1");
    assert.equal(retry.href, "http://127.0.0.1:8895/assets/AgentPages-original.js?view-retry=1");
    assert.equal(moduleAddress("AgentPages").href, "http://127.0.0.1:8895/assets/AgentPages-original.js");
    assert.equal(moduleAddress("chartRuntime").pathname, "/assets/chartRuntime-original.js");
  } finally { restore(); }
});

test("missing or invalid saved modules cannot redirect recovery outside the built local assets", () => {
  for (const path of [null, {}, { Report: 1 }, { Report: "https://example.com/assets/Report.js" }, { Report: "/api/report.js" }, { Report: "/assets/../report.js" }, { Report: "/assets/Report.js?latest=1" }, { Report: "/assets/Report.js#other" }]) {
    const restore = documentWith(path);
    try { assert.throws(() => moduleAddress("Report"), /unavailable|invalid/); }
    finally { restore(); }
  }
});

test("a view and export share one pending import and the same loaded module", async () => {
  const pending = Promise.withResolvers<{ Report: () => string; figures: number[] }>();
  let imports = 0;
  const read = moduleReader("Report", () => { imports++; return pending.promise; });
  const view = read(), exporting = read();
  assert.equal(view, exporting);
  const original = { Report: () => "same view", figures: [1, 2, 3] };
  pending.resolve(original);
  assert.equal(await view, original);
  assert.equal(await exporting, original);
  assert.equal(await read(), original);
  assert.equal(imports, 1);
});
