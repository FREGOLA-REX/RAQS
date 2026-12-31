// Controlled OAuth server and real SDK/gateway: no external account or credentials are used.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { connectorFetch } from "../src/connectors/oauth.ts";
import { startGateway } from "../src/http/server.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";
let fixture: Fixture;
before(async () => { fixture = await startEngine(); });
after(async () => { await fixture.close(); });

async function controlledSource(transport: "http" | "sse" = "http") {
  let origin = "", current = "", grants = 0, refreshes = 0, registrations = 0, calls = 0, issuedCodes = 0;
  const codes = new Map<string, { challenge: string; redirect: string; resource: string }>();
  const original = "Controlled external source\n" + "Retained evidence line.\n".repeat(7000) + "EXACT_END: not a measured result.";
  const path = transport === "sse" ? "/events" : "/mcp";
  let channel: import("node:http").ServerResponse | undefined;
  let rejectRefresh = false;
  let hold = false, waiting: (() => void) | undefined, started = false;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url!, origin);
    const json = (value: unknown, status = 200) => response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));
    if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) return void json({ resource: `${origin}${path}`, authorization_servers: [origin], scopes_supported: ["source:read"] });
    if (url.pathname === "/.well-known/oauth-authorization-server") return void json({ issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`, registration_endpoint: `${origin}/register`, response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"], authorization_response_iss_parameter_supported: true, scopes_supported: ["source:read"] });
    let body = ""; for await (const chunk of request) body += chunk;
    if (url.pathname === "/register") { registrations++; return void json({ ...JSON.parse(body), client_id: "controlled-public-client" }, 201); }
    if (url.pathname === "/authorize") {
      assert.equal(url.searchParams.get("code_challenge_method"), "S256");
      assert.equal(url.searchParams.get("resource"), `${origin}${path}`);
      const code = `controlled-code-${++issuedCodes}`;
      const redirect = url.searchParams.get("redirect_uri")!;
      codes.set(code, { challenge: url.searchParams.get("code_challenge")!, redirect, resource: url.searchParams.get("resource")! });
      const callback = new URL(redirect); callback.searchParams.set("code", code); callback.searchParams.set("state", url.searchParams.get("state")!); callback.searchParams.set("iss", origin);
      response.writeHead(302, { Location: callback.href }).end(); return;
    }
    if (url.pathname === "/token") {
      const form = new URLSearchParams(body);
      assert.equal(form.get("client_id"), "controlled-public-client");
      assert.equal(form.get("resource"), `${origin}${path}`);
      if (form.get("grant_type") === "authorization_code") {
        const code = codes.get(form.get("code")!); assert.ok(code);
        assert.equal(createHash("sha256").update(form.get("code_verifier")!).digest("base64url"), code.challenge);
        assert.equal(form.get("redirect_uri"), code.redirect); codes.delete(form.get("code")!); grants++; started = true;
        if (hold) await new Promise<void>((resolve) => { waiting = resolve; });
      } else { assert.equal(form.get("grant_type"), "refresh_token"); assert.equal(form.get("refresh_token"), "controlled-private-refresh"); refreshes++; if (rejectRefresh) return void json({ error: "invalid_grant", error_description: "Synthetic private diagnostic controlled-private-refresh" }, 400); }
      current = `controlled-private-access-${grants}-${refreshes}`;
      return void json({ access_token: current, token_type: "Bearer", refresh_token: "controlled-private-refresh", expires_in: 300, scope: "source:read" });
    }
    if (url.pathname === path || transport === "sse" && url.pathname === "/messages") {
      if (request.headers.authorization !== `Bearer ${current}` || !current) {
        response.writeHead(401, { "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource${path}"` }).end(); return;
      }
      if (transport === "sse" && request.method === "GET") { channel = response; response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" }); response.write("event: endpoint\ndata: /messages\n\n"); return; }
      if (request.method !== "POST") { response.writeHead(405).end(); return; }
      const message = JSON.parse(body) as { id?: number; method: string };
      if (message.id === undefined) { response.writeHead(202).end(); return; }
      const result = message.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "controlled-protected-source", version: "1" } }
        : message.method === "tools/list" ? { tools: [{ name: "source", description: "Read one external source", inputSchema: { type: "object" } }] }
        : (calls++, { content: [{ type: "text", text: original }] });
      const payload = { jsonrpc: "2.0", id: message.id, result };
      if (transport === "sse") { response.writeHead(202).end(); channel!.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`); return; }
      return void json(payload);
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address === "object"); origin = `http://127.0.0.1:${address.port}`;
  return { get origin() { return origin; }, get endpoint() { return origin + path; }, original, counts: () => ({ grants, refreshes, registrations, calls }), expire: () => { current = "expired-controlled-access"; }, rejectRefresh: () => { rejectRefresh = true; current = "expired-controlled-access"; }, hold: () => { hold = true; started = false; }, started: () => started, release: () => { hold = false; waiting?.(); }, async close() { waiting?.(); server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); } };
}

async function until(check: () => boolean, what: string) { const end = Date.now() + 5000; while (!check()) { if (Date.now() > end) throw new Error(what); await new Promise((resolve) => setTimeout(resolve, 20)); } }

for (const transport of ["http", "sse"] as const) test(`${transport} OAuth stays private through sign-in, exact result recovery, token refresh, replay refusal and restart`, async () => {
  const source = await controlledSource(transport); const seen: string[] = [];
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...values: unknown[]) => { warnings.push(values.map(String).join(" ")); originalWarn(...values); };
  const models = scriptedModels(({ messages, last }) => {
    seen.push(JSON.stringify(messages));
    if (last.role === "toolResult" && last.isError) return say("The source needs access before another read.");
    if (last.role === "user") return call("connector_tools", { connector: "mcp-protected-source-research" });
    if (last.role === "toolResult" && last.toolName === "connector_tools") return call("connector_call", { connector: "mcp-protected-source-research", tool: "source" });
    if (last.role === "toolResult" && last.toolName === "connector_call") return call("connector_result", { call: last.toolCallId, keyword: "EXACT_END", limit: 4000 });
    return say("The exact external source says this is not a measured result.");
  });
  let studio = await openStudio(fixture, models, `mcp-protected-${transport}`); let gateway = await startGateway(studio, { port: 0 });
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${gateway.port}${path}`, { method, headers: { "content-type": "application/json", "x-raqs-token": gateway.token }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  try {
    const manifest = { name: "Protected source", mcpServers: { research: { type: transport, url: source.endpoint } }, connectors: { "Research Assistant": ["research"] } };
    const data = execFileSync("python3", ["-c", "import sys,io,zipfile,base64\nb=io.BytesIO()\nwith zipfile.ZipFile(b,'w') as z:z.writestr('plugin.json',sys.stdin.read())\nprint(base64.b64encode(b.getvalue()).decode())"], { input: JSON.stringify(manifest), encoding: "utf8" }).trim();
    const installed = await api("POST", "/api/packages/plugins", { filename: "protected.zip", data });
    assert.equal(installed.status, 200, JSON.stringify(installed.body));
    const id = "mcp-protected-source-research";
    const begin = await api("POST", `/api/connectors/${id}/authorize`, {});
    assert.equal(begin.status, 200, JSON.stringify(begin.body)); assert.equal(begin.body.state, "pending");
    assert.equal(source.counts().calls, 0);
    const approved = await fetch(begin.body.authorization_url, { redirect: "manual" }); const callback = approved.headers.get("location")!;
    assert.equal((await fetch(callback)).status, 200); assert.equal(source.counts().grants, 1);
    assert.equal((await fetch(callback)).status, 400); assert.equal(source.counts().grants, 1, "callback replay redeems no code");
    const status = await api("GET", `/api/connectors/${id}/authorization`); assert.equal(status.body.state, "signed_in");
    assert.ok(!JSON.stringify(status.body).includes("controlled-private"));
    const chat = await studio.conversations.create(); await studio.conversations.send(chat.id, "Read the exact external source and preserve its evidence boundary."); await studio.harness.waitForIdle(BG);
    assert.equal(source.counts().calls, 1, "exact result recovery never executes the remote tool twice");
    assert.ok(!seen.join("\n").includes("controlled-private"), "host tokens never enter a model request");
    assert.equal(statSync(join(fixture.root, `mcp-protected-${transport}/plugin-settings.json`)).mode & 0o077, 0);
    const enginePlugins = await studio.engine.packages("GET", "plugins"); assert.ok(!JSON.stringify(enginePlugins).includes("controlled-private"));
    source.expire(); await (await studio.mcp.client(id)).call("source", {}); assert.equal(source.counts().refreshes, 1);
    const port = gateway.port; await gateway.close(); await studio.close();
    studio = await openStudio(fixture, models, `mcp-protected-${transport}`); gateway = await startGateway(studio, { port });
    assert.equal((await api("GET", `/api/connectors/${id}/authorization`)).body.state, "signed_in");
    await (await studio.mcp.client(id)).call("source", {}); assert.equal(source.counts().registrations, 1, "restart reuses the same issuer-bound client registration");
    source.rejectRefresh();
    await studio.conversations.send(chat.id, "Read the external source again if it is available.");
    await studio.harness.waitForIdle(BG);
    const messages = (await (await studio.conversations.conversation(chat.id)).context(BG)).messages;
    const failure = messages.findLast((message) => message.role === "toolResult" && message.toolName === "connector_tools");
    assert.ok(failure?.role === "toolResult" && failure.isError);
    assert.match(JSON.stringify(failure.content), /Plugins/, "a cached transport's authorization failure gives the same concrete sign-in route");
    assert.ok(!JSON.stringify(failure).includes("controlled-private"));
    const pendingRecord = studio.pluginSettings.authorization(id)!;
    await studio.conversations.send(chat.id, "Check whether the source is readable now.");
    await studio.harness.waitForIdle(BG);
    assert.deepEqual(studio.pluginSettings.authorization(id)?.pending, pendingRecord.pending, "a retry while authorization is pending does not replace its state");
    assert.equal(studio.pluginSettings.authorization(id)?.verifier, pendingRecord.verifier);
    assert.ok(!warnings.join("\n").includes("controlled-private"), "authorization-server private descriptions never enter SDK diagnostics");
    await api("POST", `/api/connectors/${id}/sign-out`, {});
    assert.ok(!readFileSync(join(fixture.root, `mcp-protected-${transport}/plugin-settings.json`), "utf8").includes("controlled-private"));
    // A late token response cannot restore credentials after the user signs out.
    source.hold();
    const pending = await api("POST", `/api/connectors/${id}/authorize`, {});
    const approval = await fetch(pending.body.authorization_url, { redirect: "manual" });
    const finishing = fetch(approval.headers.get("location")!);
    await until(source.started, "the controlled authorization code was not redeemed");
    await api("POST", `/api/connectors/${id}/sign-out`, {});
    source.release();
    assert.equal((await finishing).status, 400);
    assert.equal((await api("GET", `/api/connectors/${id}/authorization`)).body.state, "signed_out");
    assert.ok(!readFileSync(join(fixture.root, `mcp-protected-${transport}/plugin-settings.json`), "utf8").includes("controlled-private"));
    // Expired pending state is refused without redeeming another code.
    const expiring = await api("POST", `/api/connectors/${id}/authorize`, {});
    const expireApproval = await fetch(expiring.body.authorization_url, { redirect: "manual" });
    const record = studio.pluginSettings.authorization(id)!;
    record.pending!.expires = Date.now() - 1;
    studio.pluginSettings.saveAuthorization(id, record);
    const beforeExpired = source.counts().grants;
    assert.equal((await fetch(expireApproval.headers.get("location")!)).status, 400);
    assert.equal(source.counts().grants, beforeExpired);
    // Issuer mix-up is refused before a code exchange.
    const issuerFlow = await api("POST", `/api/connectors/${id}/authorize`, {});
    const issuerApproval = await fetch(issuerFlow.body.authorization_url, { redirect: "manual" });
    const wrongIssuer = new URL(issuerApproval.headers.get("location")!); wrongIssuer.searchParams.set("iss", source.origin + "/wrong-issuer");
    const beforeIssuer = source.counts().grants;
    assert.equal((await fetch(wrongIssuer)).status, 400); assert.equal(source.counts().grants, beforeIssuer);
    // Replacing the installed endpoint invalidates an otherwise-live pending callback and credential view.
    const replacedFlow = await api("POST", `/api/connectors/${id}/authorize`, {});
    const replacedApproval = await fetch(replacedFlow.body.authorization_url, { redirect: "manual" });
    const changed = { ...manifest, mcpServers: { research: { type: transport, url: source.endpoint + "?replacement=1" } } };
    const replacementData = execFileSync("python3", ["-c", "import sys,io,zipfile,base64\nb=io.BytesIO()\nwith zipfile.ZipFile(b,'w') as z:z.writestr('plugin.json',sys.stdin.read())\nprint(base64.b64encode(b.getvalue()).decode())"], { input: JSON.stringify(changed), encoding: "utf8" }).trim();
    assert.equal((await api("POST", "/api/packages/plugins", { filename: "replacement.zip", data: replacementData })).status, 200);
    assert.equal((await api("GET", `/api/connectors/${id}/authorization`)).body.state, "signed_out");
    assert.equal((await fetch(replacedApproval.headers.get("location")!)).status, 400);
    assert.equal(source.counts().grants, beforeIssuer);

  } finally { console.warn = originalWarn; await gateway.close(); await studio.close(); await source.close(); }
});


test("the private-auth fetch boundary preserves source responses and successful token bytes", async () => {
  const server = createServer((request, response) => {
    const source = request.url === "/mcp" || request.url === "/messages";
    const success = request.url === "/token-success";
    response.writeHead(success ? 200 : 400, { "Content-Type": "application/json", "X-Controlled": "retained" }).end(source ? '{"error":"source_validation","detail":"exact source original"}' : success ? '{"access_token":"controlled-private-success","token_type":"Bearer"}' : '{"error":"invalid_grant","error_description":"controlled-private-error","error_uri":"https://invalid.example/private"}');
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const fetch = connectorFetch(origin + "/mcp");
  try {
    assert.equal(await (await fetch(origin + "/mcp")).text(), '{"error":"source_validation","detail":"exact source original"}');
    assert.equal(await (await fetch(origin + "/messages", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call" }) })).text(), '{"error":"source_validation","detail":"exact source original"}');
    assert.equal(await (await fetch(origin + "/token-success")).text(), '{"access_token":"controlled-private-success","token_type":"Bearer"}');
    const denied = await fetch(origin + "/token-denied");
    assert.equal(denied.status, 400); assert.equal(denied.headers.get("X-Controlled"), "retained");
    const body = await denied.text(); assert.ok(body.includes("invalid_grant") && !body.includes("controlled-private") && !body.includes("error_uri"));
  } finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); }
});
