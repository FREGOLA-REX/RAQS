// Request-scoped reuse keeps the canonical web receipt, current grants, expiry and failure recovery.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { BindingDoc, TurnDoc } from "../src/agent/documents.ts";
import { UnitInfoDoc } from "../src/agent/work.ts";
import { webExtension } from "../src/agent/web.ts";
import type { EngineClient } from "../src/engine/client.ts";
import { scriptedModels, say } from "./support.ts";

function setup() {
  let time = 1000, root = "request-one", mounted = true, calls = 0, mode = "healthy";
  const models = scriptedModels(() => say("Unused."));
  const engine = { organizationNode: async () => ({ connectors: mounted ? [{ id: "web", name: "Web" }] : [] }), call: async () => {
    calls++;
    await Promise.resolve();
    if (mode === "failed") throw Error("Controlled provider failure");
    return { record: `record-${calls}`, results: [{ title: "Controlled source", url: "https://93.184.216.34/source" }], unresponsive: mode === "partial" ? ["controlled-engine"] : [] };
  } } as unknown as EngineClient;
  const api = { conversationId: 10, callId: "controlled-call", snapshot: async (doc: unknown) => doc === BindingDoc ? { kind: "workspace", toolsOff: [] }
    : doc === TurnDoc ? { root } : doc === UnitInfoDoc ? { parent: "2", start: { view: { connectors: [{ id: "web" }] } } } : undefined } as unknown as ToolExecutionApi;
  const extension = webExtension(engine, () => models, () => ({ provider: "faux", modelId: "faux-1", thinking: "off" }), () => time);
  const tool = extension.tools!.find(tool => tool.name === "web_search")!;
  const run = async (query = "same source") => {
    const result = await tool.execute({ query }, api, BG);
    const text = result.output!.find(part => part.type === "text")!;
    assert.equal(text.type, "text");
    return JSON.parse(text.text.slice(text.text.indexOf("\n") + 1));
  };
  return { run, calls: () => calls, advance: () => { time += 300001; }, next: () => { root = "request-two"; }, revoke: () => { mounted = false; }, mode: (value: string) => { mode = value; } };
}

test("concurrent identical searches share one original, and expiry or a new request fetches again", async () => {
  const fixture = setup();
  const [first, second] = await Promise.all([fixture.run(), fixture.run()]);
  assert.equal(fixture.calls(), 1);
  assert.equal(first.record, second.record);
  assert.equal(first.search_cache.cached, false);
  assert.equal(second.search_cache.cached, true);
  assert.equal(first.search_cache.fetched_at, second.search_cache.fetched_at);
  fixture.advance();
  assert.equal((await fixture.run()).search_cache.cached, false);
  fixture.next();
  await fixture.run();
  assert.equal(fixture.calls(), 3);
  fixture.revoke();
  await assert.rejects(fixture.run(), /connector_not_mounted/);
  assert.equal(fixture.calls(), 3, "a hit does not bypass the current mount");
});

test("partial and failed searches are retried instead of cached as complete evidence", async () => {
  const fixture = setup();
  fixture.mode("partial");
  await fixture.run(); await fixture.run();
  assert.equal(fixture.calls(), 2);
  fixture.mode("failed");
  await assert.rejects(fixture.run("different source"), /Controlled provider failure/);
  fixture.mode("healthy");
  const healthy = await fixture.run("different source");
  assert.equal(healthy.search_cache.cached, false);
  assert.equal(fixture.calls(), 4);
});
