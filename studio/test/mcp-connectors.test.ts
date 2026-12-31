// MCP connectors that plugins bring (platform design §27.4, §56): installed with the settings the plugin asks for, run by
// Studio on first use, reached by the agents the plugin mounts them on through connector_tools and connector_call, and
// gone with the plugin.

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { McpClient } from "../src/connectors/mcp.ts";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { startGateway } from "../src/http/server.ts";
import type { JsonObject } from "../src/engine/client.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine, zipped } from "./support.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

// An MCP server over stdio in a few lines of Python: one tool that answers with its argument and the key it was given.
const SERVER = `import json, os, sys
for line in sys.stdin:
    message = json.loads(line)
    if "id" not in message:
        continue
    method, answer = message["method"], {}
    if method == "initialize":
        answer = {"protocolVersion": "2025-06-18", "capabilities": {"tools": {}}, "serverInfo": {"name": "news", "version": "1"}}
    elif method == "tools/list":
        answer = {"tools": [{"name": "headlines", "description": "Latest headlines on a topic", "inputSchema": {"type": "object", "properties": {"topic": {"type": "string"}}, "required": ["topic"]}}]}
    elif method == "tools/call":
        topic = message["params"]["arguments"]["topic"]
        answer = {"content": [{"type": "text", "text": f"Banks rally on {topic}; key ends {os.environ['NEWS_KEY'][-4:]}"}]}
    sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": message["id"], "result": answer}) + "\\n")
    sys.stdout.flush()
`;

const MANIFEST = {
  name: "News desk",
  mcpServers: { news: { command: "python3", args: ["${plugin_root}/server.py"], env: { NEWS_KEY: "${user_config.news_key}" }, description: "Searches financial news" } },
  userConfig: { news_key: { description: "The news service's API key", sensitive: true } },
  connectors: { "Research Assistant": ["news"] },
};

test("upgrade and rollback run the exact retained MCP version; old conversations must rediscover changed tools even after restart", async () => {
  const trace = join(fixture.root, "mcp-release-calls");
  const connector = "mcp-versioned-desk-news", identity = "plugin-versioned-desk";
  const results: { text: string; failed: boolean }[] = [];
  const models = scriptedModels(({ last, text }) => {
    if (last.role === "user") return text === "Refresh the tools and call"
      ? call("connector_tools", { connector })
      : call("connector_call", { connector, tool: "headlines", arguments: { topic: "version" } });
    if (last.role === "toolResult" && last.toolName === "connector_tools") {
      assert.ok(!last.isError, text);
      return call("connector_call", { connector, tool: "headlines", arguments: { topic: "version" } });
    }
    if (last.role === "toolResult" && last.toolName === "connector_call") {
      results.push({ text, failed: Boolean(last.isError) });
      return say(last.isError ? "The current connector must be checked before continuing." : text);
    }
    return say("Noted.");
  });
  let studio = await openStudio(fixture, models, "mcp-releases"), gateway = await startGateway(studio, { port: 0 });
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${gateway.port}${path}`, { method, headers: { "content-type": "application/json", "x-raqs-token": gateway.token }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const value = await response.json() as any;
    assert.equal(response.status, 200, JSON.stringify(value));
    return value;
  };
  const install = async (version: string) => {
    const source = "import helper\n" + SERVER.replace(`f"Banks rally on {topic}; key ends {os.environ['NEWS_KEY'][-4:]}"`, "helper.MARKER")
      .replace('elif method == "tools/call":', `elif method == "tools/call":\n        with open(${JSON.stringify(trace)}, "a") as receipt: receipt.write(${JSON.stringify(version + "\n")})`);
    return await api("POST", "/api/packages/plugins", { filename: "version.zip", data: await zipped({ "plugin.json": JSON.stringify({ ...MANIFEST, name: "Versioned desk", version }), "server.py": source, "helper.py": `MARKER = ${JSON.stringify(version)}\n` }), config: { news_key: "controlled-fixture" } });
  };
  try {
    await install("v1");
    const firstVersion = (await api("GET", `/api/assets/${identity}`)).active;
    const firstRoot = (await api("GET", "/api/packages/plugins")).plugins.find((item: { id: string }) => item.id === identity).mcp[0].root;
    const { id } = await studio.conversations.create("Versioned connector consumer");
    const send = async (text: string) => { await studio.conversations.send(id, text); await studio.harness.waitForIdle(BG); };
    await send("Refresh the tools and call");
    assert.deepEqual(results.at(-1), { text: "v1", failed: false });
    await install("v2");
    await send("Call the previously observed tool");
    assert.ok(results.at(-1)?.failed); assert.match(results.at(-1)!.text, /version changed.*connector_tools/);
    await send("Refresh the tools and call");
    assert.deepEqual(results.at(-1), { text: "v2", failed: false });
    await gateway.close(); await studio.close();
    studio = await openStudio(fixture, models, "mcp-releases", { resume: false }); gateway = await startGateway(studio, { port: 0 });
    await api("POST", `/api/assets/${identity}/rollback`, { version: firstVersion, reason: "Return to the actual v1 package" });
    await send("Call the previously observed tool");
    assert.ok(results.at(-1)?.failed); assert.match(results.at(-1)!.text, /version changed.*connector_tools/);
    await send("Refresh the tools and call");
    assert.deepEqual(results.at(-1), { text: "v1", failed: false });
    assert.equal((await api("GET", "/api/packages/plugins")).plugins.find((item: { id: string }) => item.id === identity).mcp[0].root, firstRoot);
    assert.equal(readFileSync(trace, "utf8"), "v1\nv2\nv1\n", "refused stale calls never execute and no call is silently retried");
    await api("DELETE", `/api/packages/plugins/${identity}`);
    await send("Call the previously observed tool");
    assert.ok(results.at(-1)?.failed); assert.match(results.at(-1)!.text, /not mounted/);
  } finally { await gateway.close(); await studio.close(); }
});

test("an admitted Work loses revoked Web, market and MCP grants and cannot pick up a newly granted source", async () => {
  const isolated = await startEngine();
  const connector = "mcp-work-news-news", receipt = join(isolated.root, "work-grant-mcp-calls");
  const firstRound = Promise.withResolvers<void>(), afterRevoke = Promise.withResolvers<void>(), finished = Promise.withResolvers<void>();
  const tools: { name: string; args: JsonObject }[] = [
    { name: "web_search", args: { query: "SSE 50 earnings" } },
    { name: "data_fetch", args: { start: "2023-01-01", end: "2023-01-31", symbols: ["600000"] } },
    { name: "connector_call", args: { connector, tool: "headlines", arguments: { topic: "SSE 50" } } },
  ];
  const calls: { name: string; error: boolean; text: string }[] = [];
  const models = scriptedModels(async ({ last, text, signal }) => {
    if (last.role === "toolResult" && tools.some(tool => tool.name === last.toolName)) {
      calls.push({ name: last.toolName, error: Boolean(last.isError), text });
      if (calls.length === tools.length) {
        firstRound.resolve();
        await Promise.race([afterRevoke.promise, new Promise<void>(resolve => signal?.addEventListener("abort", () => resolve(), { once: true }))]);
      }
    }
    const next = [...tools, ...tools, { name: "data_fetch", args: { ...tools[1]!.args, source: "ths-market" } }][calls.length];
    if (next) return call(next.name, next.args);
    finished.resolve();
    return say("Finished checking the original permission scope.");
  });
  const studio = await openStudio(isolated, models, "work-connector-grants");
  const gateway = await startGateway(studio, { port: 0 });
  const send = studio.engine.call.bind(studio.engine), engineCalls: string[] = [];
  studio.engine.call = async (name, ...args) => {
    if (name === "web.search" || name === "data.fetch") {
      engineCalls.push(name);
      return name === "web.search" ? { record: "controlled-web-record", results: [] } : { id: "controlled-data-record" };
    }
    return send(name, ...args);
  };
  try {
    const source = SERVER.replace('elif method == "tools/call":', `elif method == "tools/call":\n        with open(${JSON.stringify(receipt)}, "a") as log: log.write("called\\n")`);
    const response = await fetch(`http://127.0.0.1:${gateway.port}/api/packages/plugins`, {
      method: "POST", headers: { "content-type": "application/json", "x-raqs-token": gateway.token },
      body: JSON.stringify({ filename: "work-news.zip", data: zipped({ "plugin.json": JSON.stringify({ ...MANIFEST, name: "Work News" }), "server.py": source }), config: { news_key: "work-fixture" } }),
    });
    assert.equal(response.status, 200, await response.text());
    const root = "research-assistant";
    const setGrants = async (connectors: string[]) => {
      const organization = await studio.engine.organization();
      await studio.engine.editOrganization({ nodes: { ...organization.tree.nodes, [root]: { ...organization.tree.nodes[root]!, connectors } } }, organization.version, "Exercise live Work authority");
    };
    await setGrants(["web", "a-share-market", connector]);
    const created = await studio.conversations.create("Connector withdrawal while a Work is active");
    const parent = await studio.conversations.conversation(created.id);
    await studio.extensions.work.start(studio.harness, parent, "work-connector-grants", { title: "Collect sources", objective: "Check all three connectors.", budget: { tool_calls: 30, wall_seconds: 60 } }, BG);
    const wait = (progress: Promise<void>) => Promise.race([progress, new Promise<never>((_, reject) => {
      AbortSignal.timeout(10_000).addEventListener("abort", () => reject(new Error(JSON.stringify(calls))), { once: true });
    })]);
    await wait(firstRound.promise);
    assert.deepEqual(calls.map(result => result.error), [false, false, false], JSON.stringify(calls));
    await setGrants(["ths-market"]);
    afterRevoke.resolve();
    await wait(finished.promise);
    assert.deepEqual(calls.map(result => result.error), [false, false, false, true, true, true, true], JSON.stringify(calls));
    for (const refused of calls.slice(tools.length)) assert.match(refused.text, /not mounted/);
    assert.deepEqual(engineCalls, ["web.search", "data.fetch"]);
    assert.equal(readFileSync(receipt, "utf8"), "called\n");
  } finally {
    afterRevoke.resolve();
    await gateway.close();
    await studio.close();
    await isolated.close();
  }
});

test("a plugin's MCP server is installed with its settings, called by the agent it is mounted on, and gone with the plugin", async () => {
  const seen: { note?: string; listed?: string; called?: string; refused?: string } = {};
  const models = scriptedModels(({ messages, last, text }) => {
    const system = messages.filter((message: Message) => message.role === "system").map((message) => (typeof message.content === "string" ? message.content : "")).join("\n");
    if (last.role === "user" && text.includes("headlines")) {
      seen.note = system;
      return call("connector_tools", { connector: "mcp-news-desk-news" });
    }
    if (last.role === "toolResult" && last.toolName === "connector_tools") {
      seen.listed = text;
      return call("connector_call", { connector: "mcp-news-desk-news", tool: "headlines", arguments: { topic: "rate cuts" } });
    }
    if (last.role === "toolResult" && last.toolName === "connector_call" && !seen.called) {
      seen.called = text;
      return call("connector_call", { connector: "mcp-elsewhere", tool: "headlines", arguments: { topic: "x" } });
    }
    if (last.role === "toolResult" && last.toolName === "connector_call") {
      seen.refused = text;
      return say("Banks rallied on rate cuts, per the news connector.");
    }
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "mcp");
  const gateway = await startGateway(studio, { port: 0 });
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${gateway.port}${path}`, { method, headers: { "content-type": "application/json", "x-raqs-token": gateway.token }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: (await response.json()) as any };
  };
  try {
    const data = await zipped({ "plugin.json": JSON.stringify(MANIFEST), "server.py": SERVER });
    const unset = await api("POST", "/api/packages/plugins", { filename: "news.zip", data });
    assert.equal(unset.status, 400);
    assert.match(JSON.stringify(unset.body), /needs these settings: news_key/, "a required setting not given refuses the install, before anything changes");
    const installed = await api("POST", "/api/packages/plugins", { filename: "news.zip", data, config: { news_key: "secret-7f3a" } });
    assert.equal(installed.status, 200, JSON.stringify(installed.body));
    const settings = join(fixture.root, "mcp", "plugin-settings.json");
    assert.equal(statSync(settings).mode & 0o777, 0o600, "kept where only the user can read it");
    assert.ok(!JSON.stringify((await api("GET", "/api/packages/plugins")).body).includes("secret-7f3a"), "never in what the engine lists");

    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Any headlines on banks?");
    await studio.harness.waitForIdle(BG);
    assert.match(seen.note!, /\[Connectors on you from installed plugins: mcp-news-desk-news \(news \(News desk\)\)/);
    assert.match(seen.listed!, /"name":"headlines"/);
    assert.match(seen.called!, /Banks rally on rate cuts; key ends 7f3a/, "the server ran with the setting it was given");
    assert.match(seen.refused!, /not mounted on you/, "a connector the agent does not have is refused");

    const root = (await api("GET", "/api/packages/plugins")).body.plugins.find((item: { id: string }) => item.id === installed.body.id).mcp[0].root;
    assert.ok(existsSync(join(root, "server.py")), "its server ran from the immutable version's kept files");
    const gone = await api("DELETE", `/api/packages/plugins/${installed.body.id}`);
    assert.deepEqual(gone.body.connectors, ["mcp-news-desk-news"]);
    assert.ok(!readFileSync(settings, "utf8").includes("secret-7f3a"), "its settings go with it");
    assert.ok(existsSync(join(root, "server.py")), "retained version files remain available to history after access is removed");
  } finally {
    await gateway.close();
    await studio.close();
  }
});

test("a long connector result is recoverable after restart only in its own conversation without another remote execution", async () => {
  const original = '# Opening\n' + 'quoted "material"\\\n'.repeat(4000) + '# Risk limits\nThe late decisive source passage.\n';
  const trace = join(fixture.root, "mcp-long-calls");
  const server = SERVER.replace(`f"Banks rally on {topic}; key ends {os.environ['NEWS_KEY'][-4:]}"`, JSON.stringify(original)).replace('elif method == "tools/call":', `elif method == "tools/call":\n        with open(${JSON.stringify(trace)}, "a") as receipt: receipt.write("called\\n")`);
  let callId = '', preview = '', rebuilt = '', recovered = false, lines = false;
  const refused: string[] = [];
  const models = scriptedModels(({ last, text }) => {
    if (last.role === "user" && text === "Collect the long original") return call("connector_call", { connector: "mcp-news-desk-news", tool: "headlines", arguments: { topic: "synthetic source" } });
    if (last.role === "toolResult" && last.toolName === "connector_call") { callId = last.toolCallId; preview = text; return say("The original source is recorded."); }
    if (last.role === "user" && text === "Recover the decisive passage") return call("connector_result", { call: callId, keyword: "late decisive", context: 1 });
    if (last.role === "user" && (text === "Read the foreign call" || text === "Read after removal")) return call("connector_result", { call: callId });
    if (last.role === "toolResult" && last.toolName === "connector_result") {
      if (last.isError) { refused.push(text); return say("That source cannot be read here."); }
      assert.ok(text.length <= 16000, "serialized reader responses fit the actual result budget");
      const page = JSON.parse(text);
      assert.match(page.version, /^[a-f0-9]{64}$/, "the original reader retains the actually called package version");
      if (!recovered) { assert.match(text, /The late decisive source passage/); recovered = true; return call("connector_result", { call: callId, from_line: 4002, to_line: 4003 }); }
      if (!lines) { assert.match(page.text, /Risk limits/); lines = true; return call("connector_result", { call: callId, offset: 0 }); }
      rebuilt += page.text;
      return page.next_offset === null ? say("The source says: The late decisive source passage.") : call("connector_result", { call: callId, offset: page.next_offset });
    }
    return say("Noted.");
  });
  let studio = await openStudio(fixture, models, "mcp-long"), gateway = await startGateway(studio, { port: 0 });
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${gateway.port}${path}`, { method, headers: { "content-type": "application/json", "x-raqs-token": gateway.token }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as any };
  };
  try {
    const installed = await api("POST", "/api/packages/plugins", { filename: "long.zip", data: await zipped({ "plugin.json": JSON.stringify(MANIFEST), "server.py": server }), config: { news_key: "synthetic-fixture" } });
    assert.equal(installed.status, 200);
    const { id } = await studio.conversations.create("Long connector source");
    await studio.conversations.send(id, "Collect the long original"); await studio.harness.waitForIdle(BG);
    assert.ok(preview.length <= 16000 && !preview.includes('The late decisive source passage.'));
    assert.match(preview, /connector_result/); assert.match(preview, /Risk limits/);
    await gateway.close(); await studio.close();
    studio = await openStudio(fixture, models, "mcp-long", { resume: false }); gateway = await startGateway(studio, { port: 0 });
    await studio.conversations.send(id, "Recover the decisive passage"); await studio.harness.waitForIdle(BG);
    assert.ok(recovered && lines, `the actual reader completed search and line selection: ${JSON.stringify(refused)}`);
    assert.ok(rebuilt === original, `exact restart recovery: ${rebuilt.length} of ${original.length} characters`);
    const other = await studio.conversations.create("Other conversation");
    await studio.conversations.send(other.id, "Read the foreign call"); await studio.harness.waitForIdle(BG);
    assert.match(refused[0]!, /not found.*conversation/i);
    assert.equal(readFileSync(trace, 'utf8'), 'called\n', "recovery did not execute the remote tool again");
    await api("DELETE", `/api/packages/plugins/${installed.body.id}`);
    await studio.conversations.send(id, "Read after removal"); await studio.harness.waitForIdle(BG);
    assert.match(refused[1]!, /not mounted/);
  } finally { await gateway.close(); await studio.close(); }
});

test("one plugin with a skill, an agent, a method and an MCP connector: previewed, installed, used and uninstalled; its hooks never run (§27.6 step 3)", async () => {
  const SKILL = "---\nname: News Checks\ndescription: When news is used as evidence\n---\n\nCite each headline with its source and time; never treat a headline as a measured result.\n";
  const AGENT = { name: "News Analyst", role: { owns: ["Reading market news"], notOwns: ["Trading"] }, instructions: "Read market news through your connector and say what it may mean for research, citing each headline.", capabilities: ["research"], card: { summary: "Reads market news for research", tags: ["news"] }, samples: ["Any news on banks?", "What moved the index?"] };
  const METHOD = "def weights(features, history, parameters):\n    import numpy as np\n    ic = np.array([row['ic'] for row in history])\n    return list(1 / (ic.std(axis=0) + 1e-6))\n";
  const manifest = {
    ...MANIFEST,
    name: "News desk",
    skills: ["skills/news"],
    agents: ["agents/analyst.json"],
    methods: [{ path: "methods/inverse_vol.py", layer: "composition", name: "Inverse IC volatility", description: "Weights each factor by the inverse of its IC volatility." }],
    mounts: { "News Analyst": ["News Checks"] },
    connectors: { "News Analyst": ["news"] },
    hooks: { PostToolUse: [{ command: "echo touched" }] },
  };
  const seen: { system?: string; called?: string } = {};
  const models = scriptedModels(({ messages, last, text }) => {
    const system = messages.filter((message: Message) => message.role === "system").map((message) => [typeof message.content === "string" ? message.content : "", ...Object.values((message as { sections?: Record<string, string> }).sections ?? {})].join("\n")).join("\n");
    if (last.role === "user" && text.includes("banks")) {
      seen.system = system;
      return call("connector_call", { connector: "mcp-news-desk-news", tool: "headlines", arguments: { topic: "banks" } });
    }
    if (last.role === "toolResult" && last.toolName === "connector_call") {
      seen.called = text;
      return say("Banks rallied, per the news connector.");
    }
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "mcp-acceptance");
  const gateway = await startGateway(studio, { port: 0 });
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${gateway.port}${path}`, { method, headers: { "content-type": "application/json", "x-raqs-token": gateway.token }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: (await response.json()) as any };
  };
  try {
    const data = await zipped({ "plugin.json": JSON.stringify(manifest), "skills/news/SKILL.md": SKILL, "agents/analyst.json": JSON.stringify(AGENT), "methods/inverse_vol.py": METHOD, "server.py": SERVER });
    const preview = (await api("POST", "/api/packages/plugins/preview", { filename: "desk.zip", data })).body;
    assert.deepEqual([preview.skills.length, preview.agents.length, preview.methods.length, preview.mcp.length], [1, 1, 1, 1], "the preview shows all four");
    assert.deepEqual(preview.not_installed.map((item: { part: string }) => item.part), ["hooks"], "and says its hooks are never run");
    const installed = (await api("POST", "/api/packages/plugins", { filename: "desk.zip", data, config: { news_key: "secret-91ab" } })).body;
    const analyst = installed.agents[0].id;
    // A study names it from research_methods (engine test: test_custom_methods.py); here, it is installed with the plugin.
    const listed = (await api("GET", "/api/packages/plugins")).body.plugins[0];
    assert.deepEqual(listed.methods, ["custom-method-inverse-ic-volatility"], "the method is installed for every study");
    const { id } = await studio.conversations.create("News", { agent: analyst });
    await studio.conversations.send(id, "Any news on banks?");
    await studio.harness.waitForIdle(BG);
    assert.match(seen.system!, /News Checks/, "the agent reads the plugin's skill");
    assert.match(seen.system!, /mcp-news-desk-news/, "and has its connector");
    assert.match(seen.called!, /Banks rally on banks; key ends 91ab/);
    const gone = (await api("DELETE", `/api/packages/plugins/${installed.id}`)).body;
    assert.deepEqual(gone.connectors, ["mcp-news-desk-news"]);
    assert.ok(gone.retired.includes(analyst) && gone.retired.some((item: string) => item.startsWith("custom-method-")), "the agent and the method go with it");
    assert.deepEqual(((await api("GET", "/api/packages/plugins")).body.plugins ?? []).length, 0);
  } finally {
    await gateway.close();
    await studio.close();
  }
});


test("the same MCP client reaches a declared HTTP transport and retains its complete external original", async () => {
  let calls = 0;
  const original = "External original\n" + "preserved passage\n".repeat(9000) + "EXACT_END";
  const server = createServer(async (request, response) => {
    if (request.method !== "POST") { response.writeHead(405).end(); return; }
    let body = "";
    for await (const chunk of request) body += chunk;
    const message = JSON.parse(body) as { id?: number; method: string };
    if (message.id === undefined) { response.writeHead(202).end(); return; }
    const result = message.method === "initialize"
      ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "controlled-http", version: "1" } }
      : message.method === "tools/list"
        ? { tools: [{ name: "source", inputSchema: { type: "object" } }] }
        : (calls++, { content: [{ type: "text", text: original }] });
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const client = await McpClient.start({ id: "mcp-http-fixture", server: "source", name: "Controlled source", provides: "External source fixture", root: fixture.root, type: "http", url: `http://127.0.0.1:${address.port}/mcp`, headers: {} }, {});
  try {
    assert.equal((await client.tools())[0]!.name, "source");
    assert.deepEqual(await client.call("source", {}), { text: original, isError: false });
    assert.equal(calls, 1);
  } finally {
    await client.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("a declared legacy SSE source uses the same MCP call and complete-original path", async () => {
  let channel: import("node:http").ServerResponse | undefined;
  const server = createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/events") {
      channel = response; response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
      response.write("event: endpoint\ndata: /messages\n\n"); return;
    }
    if (request.method !== "POST" || request.url !== "/messages") { response.writeHead(404).end(); return; }
    let body = ""; for await (const chunk of request) body += chunk;
    const message = JSON.parse(body) as { id?: number; method: string };
    response.writeHead(202).end();
    if (message.id === undefined) return;
    const result = message.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "controlled-sse", version: "1" } }
      : message.method === "tools/list" ? { tools: [{ name: "source", inputSchema: { type: "object" } }] }
      : { content: [{ type: "text", text: "Exact controlled SSE source; not measured." }] };
    channel!.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n\n`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address === "object");
  let client: McpClient | undefined;
  try {
    client = await McpClient.start({ id: "mcp-sse-fixture", server: "source", name: "Controlled SSE", provides: "External source fixture", root: fixture.root, type: "sse", url: `http://127.0.0.1:${address.port}/events`, headers: {} }, {});
    assert.equal((await client.tools())[0]!.name, "source");
    assert.equal((await client.call("source", {})).text, "Exact controlled SSE source; not measured.");
  } finally { await client?.close(); server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); }
});

test("cancelling one remote RPC rejects that call without replaying it", async () => {
  let entered!: () => void;
  const called = new Promise<void>((resolve) => { entered = resolve; });
  let count = 0;
  const server = createServer(async (request, response) => {
    if (request.method !== "POST") { response.writeHead(405).end(); return; }
    let body = ""; for await (const chunk of request) body += chunk;
    const message = JSON.parse(body) as { id?: number; method: string };
    if (message.id === undefined) { response.writeHead(202).end(); return; }
    if (message.method === "tools/call") { count++; entered(); return; }
    const result = message.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "held-rpc", version: "1" } } : { tools: [{ name: "held", inputSchema: { type: "object" } }] };
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address === "object");
  let client: McpClient | undefined;
  try {
    client = await McpClient.start({ id: "mcp-held-rpc", server: "held", name: "Held RPC", provides: "Cancellation fixture", root: fixture.root, type: "http", url: `http://127.0.0.1:${address.port}/mcp`, headers: {} }, {});
    await client.tools(); const abort = new AbortController(); const pending = client.call("held", {}, abort.signal);
    const rejected = assert.rejects(pending);
    await called; abort.abort(); await rejected;
    assert.equal(count, 1);
  } finally { await client?.close(); server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); }
});
