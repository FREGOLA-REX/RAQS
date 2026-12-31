import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { McpConnectors, PluginSettings, type McpServer } from "../src/connectors/mcp.ts";

function gate() {
  let release!: () => void;
  return { promise: new Promise<void>((resolve) => { release = resolve; }), release: () => release() };
}

async function endpoint(t: TestContext, value: string | ((headers: IncomingHttpHeaders) => string), initialize?: () => Promise<void>) {
  let starts = 0, calls = 0;
  const server = createServer(async (request, response) => {
    if (request.method !== "POST") { response.writeHead(405).end(); return; }
    let body = "";
    for await (const part of request) body += part;
    const message = JSON.parse(body) as { id?: number; method: string };
    if (message.id === undefined) { response.writeHead(202).end(); return; }
    if (message.method === "initialize") { starts++; await initialize?.(); }
    const result = message.method === "initialize"
      ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "version-fixture", version: "1" } }
      : message.method === "tools/list" ? { tools: [{ name: "version", inputSchema: { type: "object" } }] }
        : (calls++, { content: [{ type: "text", text: typeof value === "string" ? value : value(request.headers) }] });
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address === "object");
  t.after(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); });
  return { url: `http://127.0.0.1:${address.port}/mcp`, counts: () => ({ starts, calls }) };
}

function fixture(t: TestContext, url: string) {
  const root = mkdtempSync(join(tmpdir(), "raqs-mcp-version-"));
  const settings = new PluginSettings(join(root, "settings.json"));
  let server: McpServer & { plugin: string } = { id: "mcp-version", server: "source", plugin: "plugin-version", name: "Controlled source", provides: "Version fixture", root, type: "http", url, headers: {} };
  const manager = new McpConnectors(async () => [server], settings);
  t.after(async () => { await manager.stop(); rmSync(root, { recursive: true, force: true }); });
  return { manager, settings, get: () => server, set: (next: typeof server) => { server = next; } };
}

test("connector reuse is for the same configuration; a changed endpoint runs the new source", async (t) => {
  const first = await endpoint(t, "v1"), second = await endpoint(t, "v2");
  const f = fixture(t, first.url), a = await f.manager.client("mcp-version");
  assert.equal(await f.manager.client("mcp-version"), a);
  assert.equal((await a.call("version", {})).text, "v1");
  f.set({ ...f.get(), type: "http", url: second.url, headers: {} });
  const b = await f.manager.client("mcp-version");
  assert.equal((await b.call("version", {})).text, "v2");
  assert.notEqual(a, b);
  assert.equal(a.alive, false);
  assert.deepEqual(first.counts(), { starts: 1, calls: 1 });
  assert.deepEqual(second.counts(), { starts: 1, calls: 1 });
});

test("concurrent callers share one configuration start without replaying either call", async (t) => {
  const source = await endpoint(t, "same"), f = fixture(t, source.url);
  const answers = await Promise.all([1, 2].map(() => f.manager.request("mcp-version", (client) => client.call("version", {}))));
  assert.deepEqual(answers.map((answer) => answer.text), ["same", "same"]);
  assert.deepEqual(source.counts(), { starts: 1, calls: 2 });
});

test("configuration and package-root changes cannot reuse the old client", async (t) => {
  const source = await endpoint(t, (headers) => `${headers["x-fixture-version"]}:${headers["x-fixture-root"]}`);
  const f = fixture(t, source.url);
  f.settings.set("plugin-version", { version: "one" });
  f.set({ ...f.get(), type: "http", url: source.url, headers: { "X-Fixture-Version": "${user_config.version}", "X-Fixture-Root": "${plugin_root}" } });
  const call = () => f.manager.request("mcp-version", (client) => client.call("version", {}));
  assert.equal((await call()).text, `one:${f.get().root}`);
  f.settings.set("plugin-version", { version: "two" });
  assert.equal((await call()).text, `two:${f.get().root}`);
  f.set({ ...f.get(), root: join(f.get().root, "next-package-version") });
  assert.equal((await call()).text, `two:${f.get().root}`);
  assert.deepEqual(source.counts(), { starts: 3, calls: 3 });
});

for (const action of ["replace", "stop"] as const) {
  test(`a pending connector start cannot reappear after ${action}`, async (t) => {
    const entered = gate(), release = gate();
    const first = await endpoint(t, "old", async () => { entered.release(); await release.promise; });
    const second = await endpoint(t, "current");
    const f = fixture(t, first.url);
    const pending = f.manager.client("mcp-version");
    await entered.promise;
    const rejected = assert.rejects(pending);
    let next: ReturnType<McpConnectors["client"]> | undefined;
    let stopped: Promise<void> | undefined;
    if (action === "replace") {
      f.set({ ...f.get(), type: "http", url: second.url, headers: {} });
      next = f.manager.client("mcp-version");
    } else stopped = f.manager.stop(["mcp-version"]);
    release.release();
    await rejected;
    await stopped;
    if (next) {
      const client = await next;
      assert.equal((await client.call("version", {})).text, "current");
      assert.equal(await f.manager.client("mcp-version"), client);
      assert.deepEqual(second.counts(), { starts: 1, calls: 1 });
    }
    assert.deepEqual(first.counts(), { starts: 1, calls: 0 });
  });
}
