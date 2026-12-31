// The Market view's reads through the gateway (platform design §186): a dataset, symbol or run that is not there is
// 404 with the engine's code, never the gateway's generic refusal; the reads themselves are tested on the engine.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { startGateway } from "../src/http/server.ts";
import { type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

test("a market read of something that is not there is 404 with its code", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("Nothing to do.")), "market-gateway");
  const gateway = await startGateway(studio, { port: 0 });
  const read = async (path: string) => {
    const response = await fetch(`http://127.0.0.1:${gateway.port}${path}`, { headers: { "x-raqs-token": gateway.token } });
    return { status: response.status, body: (await response.json()) as { code?: string } };
  };
  try {
    assert.deepEqual(await read("/api/market/data-0000000000000000000a/SIM0001"), { status: 404, body: { code: "dataset_missing", message: "data-0000000000000000000a" } });
    assert.deepEqual((await read("/api/market/not-a-dataset/SIM0001")).status, 404);
    for (const path of ["/api/runs/run-nobody/holdings", "/api/runs/run-nobody/holdings/SIM0001", "/api/runs/run-nobody/rebalances", "/api/runs/run-nobody/exposure"]) {
      const missing = await read(path);
      assert.equal(missing.status, 404, path);
      assert.equal(missing.body.code, "market_run", path);
    }
  } finally {
    await gateway.close();
    await studio.close();
  }
});
