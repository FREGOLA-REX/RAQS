// A data connector's key (platform design §190): entered once as the Tonghuashun plugin's setting, never echoed, sent
// with a download only when the caller may use that source, and taken by the engine for that call alone. The download
// itself is tested on the engine with recorded answers; nothing here reaches Tonghuashun.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { BindingDoc, conversationId } from "../src/agent/documents.ts";
import { UnitInfoDoc, WorkDoc } from "../src/agent/work.ts";
import { setTimeout as delay } from "node:timers/promises";
import { dataAccess } from "../src/agent/engine-tools.ts";
import { dataSecrets } from "../src/connectors/data-keys.ts";
import type { GrantReader } from "../src/connectors/grants.ts";
import { EngineError, type EngineClient } from "../src/engine/client.ts";
import { startGateway } from "../src/http/server.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

const PLUGIN = "plugin-tonghuashun-financial-data";
const KEY = "test-key-never-shown";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

test("the key is set and removed as the plugin's setting, checked against what it asks for, and never echoed", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("Nothing to do.")), "data-keys-settings");
  const gateway = await startGateway(studio, { port: 0 });
  const packages = studio.engine.packages.bind(studio.engine);
  let installed = true;
  studio.engine.packages = (async (method: string, path: string, body?: unknown) =>
    method === "GET" && path === "plugins" ? { plugins: installed ? [{ id: PLUGIN, user_config: { api_key: { sensitive: true } }, mcp: [] }] : [] } : packages(method as never, path, body as never)) as typeof studio.engine.packages;
  studio.engine.dataSources = (async () => ({ sources: [{ id: "ths-market", name: "Tonghuashun Market Data", status: "needs_key", plugin: PLUGIN, families: [] }, { id: "a-share-market", name: "A-share Market Data", status: "needs_network", families: [] }] })) as typeof studio.engine.dataSources;
  const put = async (id: string, settings: unknown) => {
    const response = await fetch(`http://127.0.0.1:${gateway.port}/api/packages/plugins/${id}/settings`, { method: "PUT", headers: { "x-raqs-token": gateway.token, "content-type": "application/json" }, body: JSON.stringify({ settings }) });
    return { status: response.status, text: await response.text() };
  };
  const status = async () => {
    const read = (await (await fetch(`http://127.0.0.1:${gateway.port}/api/data/sources`, { headers: { "x-raqs-token": gateway.token } })).json()) as { sources: { id: string; status: string }[] };
    return Object.fromEntries(read.sources.map((source) => [source.id, source.status]));
  };
  try {
    assert.deepEqual(await status(), { "ths-market": "needs_key", "a-share-market": "needs_network" });
    const saved = await put(PLUGIN, { api_key: ` ${KEY} ` });
    assert.equal(saved.status, 200);
    assert.deepEqual(JSON.parse(saved.text), { saved: ["api_key"], removed: [] });
    assert.ok(!saved.text.includes(KEY), "the answer never carries the key");
    assert.equal(studio.pluginSettings.of(PLUGIN).api_key, KEY, "kept trimmed, with the plugin's settings");
    assert.deepEqual(dataSecrets(studio.pluginSettings), { "ths-market": KEY });
    assert.equal((await status())["ths-market"], "available");
    assert.equal((await put(PLUGIN, { region: "cn" })).status, 400, "only what the plugin asks for");
    assert.equal((await put(PLUGIN, { api_key: "  " })).status, 400);
    assert.equal((await put(PLUGIN, {})).status, 400);
    assert.equal((await put("plugin-nobody", { api_key: KEY })).status, 404);
    assert.deepEqual(JSON.parse((await put(PLUGIN, { api_key: null })).text), { saved: [], removed: ["api_key"] });
    assert.deepEqual(dataSecrets(studio.pluginSettings), {});
    assert.equal((await status())["ths-market"], "needs_key");
    installed = false;
    assert.equal((await status())["ths-market"], "needs_plugin");
  } finally {
    await gateway.close();
    await studio.close();
  }
});

test("a download sends the key only to a caller with the source's connector, and only for a data tool", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("Nothing to do.")), "data-keys-access");
  try {
    studio.pluginSettings.set(PLUGIN, { api_key: KEY });
    const nodes: Record<string, string[]> = { both: ["a-share-market", "ths-market"], bao: ["a-share-market"], ths: ["ths-market"] };
    const engine = {
      organizationNode: async (node: string) => (nodes[node] ? { connectors: nodes[node].map((id) => ({ id, name: id })) } : Promise.reject(new EngineError("organization_node", "not adopted", 422))),
      datasetRefreshSource: async () => ({ connector: "ths-market" }),
    } as unknown as EngineClient;
    const access = (tool: string, source: string | undefined, node: string, connectors?: string[]) => {
      const reader = { conversationId: 10, snapshot: async (doc: unknown) => doc === BindingDoc ? { kind: "workspace", node, trial: node === "trial" }
        : doc === UnitInfoDoc && connectors ? { parent: "2", start: { view: { connectors: connectors.map(id => ({ id })) } } } : undefined } as unknown as GrantReader;
      return dataAccess(engine, tool, source ? { source } : { dataset: "owned-market" }, reader, BG, studio.pluginSettings);
    };
    assert.deepEqual(await access("data.fetch", "ths-market", "both"), { secrets: { "ths-market": KEY } });
    assert.deepEqual(await access("data.refresh", undefined, "both"), { secrets: { "ths-market": KEY } });
    assert.deepEqual(await access("data.fetch", undefined, "bao"), { secrets: {} }, "no key where its connector is not mounted");
    assert.match((await access("data.fetch", "ths-market", "bao")).refused ?? "", /ths-market data source's connector is not mounted/);
    assert.match((await access("data.fetch", undefined, "ths")).refused ?? "", /a-share-market data source's connector is not mounted/);
    assert.match((await access("data.fetch", undefined, "trial")).refused ?? "", /not mounted/);
    assert.match((await access("data.refresh", undefined, "bao", ["a-share-market", "ths-market"])).refused ?? "", /ths-market data source/);
    assert.match((await access("data.refresh", undefined, "both", ["a-share-market"])).refused ?? "", /ths-market data source/);
    assert.deepEqual(await access("study.run", "ths-market", "both"), {});
  } finally {
    await studio.close();
  }
});

test("the engine takes the key for the call it came with and says when it is missing", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("Nothing to do.")), "data-keys-engine");
  const fetchCall = (secrets?: Record<string, string>) =>
    studio.engine.call("data.fetch", { start: "2024-01-02", end: "2024-01-31", symbols: ["600001"], source: "ths-market" }, { kind: "workspace" }, `data-keys/${Math.random()}`, { ui: true }, undefined, secrets).then(
      () => "done",
      (error: EngineError) => error.code,
    );
  try {
    assert.equal(await fetchCall(), "data_key");
    // With the key the download goes on, to the symbol check that comes before any request to Tonghuashun.
    assert.equal(await fetchCall({ "ths-market": KEY }), "market_symbol");
  } finally {
    await studio.close();
  }
});

test("a general child stays within its parent's opening Connector authority", async () => {
  const isolated = await startEngine();
  const reached = Promise.withResolvers<void>(), dispatch = Promise.withResolvers<void>();
  const studio = await openStudio(isolated, scriptedModels(async ({ last, text }) => {
    if (last.role === "user" && text.includes('Work: Prepare the fee review')) {
      reached.resolve();
      await dispatch.promise;
      return call("work_start", { title: "Read the fee worksheet", objective: "Report the historical fee categories from the workspace." });
    }
    return say("The fee categories were commission, slippage, and sell tax.");
  }), "nested-data-ceiling");
  const setGrants = async (connectors: string[]) => {
    const organization = await studio.engine.organization();
    const root = organization.root;
    await studio.engine.editOrganization({ nodes: { ...organization.tree.nodes, [root]: { ...organization.tree.nodes[root]!, connectors } } }, organization.version, "Set the fee review's connectors");
  };
  try {
    await setGrants(["a-share-market"]);
    const { id } = await studio.conversations.create("Review modeled fee categories");
    const conversation = await studio.conversations.conversation(id);
    const parent = await studio.extensions.work.start(studio.harness, conversation, "fee-grants", { title: "Prepare the fee review", objective: "Read the historical fee worksheet and summarize the modeled categories." }, BG);
    await Promise.race([reached.promise, delay(6000).then(() => { throw new Error("The parent Work did not start"); })]);
    await setGrants(["a-share-market", "ths-market"]);
    dispatch.resolve();
    for (let attempt = 0; attempt < 200; attempt++) {
      const child = (await studio.harness.snapshot(WorkDoc, conversationId(parent.conversation)!, BG))?.units.u1;
      if (child) {
        const admitted = await studio.harness.snapshot(UnitInfoDoc, conversationId(child.conversation)!, BG);
        assert.deepEqual(admitted?.start?.view.connectors.map(item => item.id), ["a-share-market"]);
        return;
      }
      await delay(30);
    }
    throw new Error("The same-identity child Work did not start");
  } finally {
    dispatch.resolve();
    await studio.close();
    await isolated.close();
  }
});
