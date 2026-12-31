// MCP servers that installed plugins bring (platform design §27.4, §56): Studio runs each one on first use and talks to
// it through the same SDK over stdio, Streamable HTTP or legacy SSE. Its tools reach agents only through connector_tools and connector_call,
// for the agents the organization mounts the connector on; nothing they return reaches the engine or a measurement. The
// settings a plugin asked for at installation (credentials among them) are kept in a file only the user can read, filled
// into the server's environment when it starts, and never written to a log.

import { Client, SSEClientTransport, StreamableHTTPClientTransport, type OAuthClientProvider, type Transport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { logger } from "../log.ts";
import { connectorFetch, ConnectorOAuth, ConnectorSignInRequired, type ConnectorAuthorizationRecord } from "./oauth.ts";

const log = logger("mcp");
const START_MS = 20_000;
const CALL_MS = 120_000;

/** One installed MCP server as the engine lists it with its plugin. */
type ServerIdentity = { id: string; server: string; name: string; provides: string; root: string; package_version?: string };
export type McpServer = ServerIdentity & (
  | { type?: "stdio"; command: string; args: string[]; env: Record<string, string> }
  | { type: "http" | "sse"; url: string; headers: Record<string, string> }
);
export type McpTool = { name: string; description?: string; inputSchema?: unknown };

/** Public installed definition only; resolved private settings never enter a retained tool receipt. */
export function connectorVersion(server: McpServer): string {
  return server.package_version ?? createHash("sha256").update(JSON.stringify(server)).digest("hex");
}

export class ConnectorVersionChanged extends Error {
  constructor() { super("The connector version changed. Use connector_tools to inspect its current tools before calling it again."); }
}

/** The settings each plugin was given at installation, by plugin id: a file only the user can read. */
export class PluginSettings {
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  private all(): Record<string, Record<string, unknown>> {
    try {
      if (!existsSync(this.path)) return {};
      const value: unknown = JSON.parse(readFileSync(this.path, "utf8"));
      if (!value || typeof value !== "object" || Array.isArray(value) || Object.values(value).some((entry) => !entry || typeof entry !== "object" || Array.isArray(entry))) throw new Error("Invalid settings structure");
      return value as Record<string, Record<string, unknown>>;
    } catch {
      throw new Error("Plugin settings could not be read; preserve the file and restore valid settings before changing credentials.");
    }
  }

  private write(all: Record<string, unknown>): void {
    const pending = `${this.path}.${randomUUID()}.pending`;
    writeFileSync(pending, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(pending, this.path);
    chmodSync(this.path, 0o600);
  }

  authorization(id: string): ConnectorAuthorizationRecord | undefined {
    return this.all()[`oauth:${id}`] as ConnectorAuthorizationRecord | undefined;
  }
  saveAuthorization(id: string, value: ConnectorAuthorizationRecord | undefined): void {
    const all = this.all();
    if (value === undefined) delete all[`oauth:${id}`];
    else all[`oauth:${id}`] = value;
    this.write(all);
  }

  of(plugin: string): Record<string, string> {
    return Object.fromEntries(Object.entries(this.all()[plugin] ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  }

  set(plugin: string, values: Record<string, string>): void {
    const all = { ...this.all(), [plugin]: values };
    this.write(all);
  }

  remove(plugin: string): void {
    const all = this.all();
    if (!(plugin in all)) return;
    delete all[plugin];
    this.write(all);
  }
}

/** ${plugin_root} and ${user_config.<key>} filled in; a setting the server needs but was not given stops it. */
export function filled(text: string, root: string, settings: Record<string, string>): string {
  return text.replace(/\$\{([a-z_]+)(?:\.([A-Za-z0-9_]+))?\}/g, (_whole, kind: string, key?: string) => {
    if (kind === "plugin_root") return root;
    if (kind === "user_config" && key !== undefined) {
      if (settings[key] === undefined) throw new Error(`The plugin's setting ${key} was not given at installation`);
      return settings[key]!;
    }
    throw new Error(`Unknown placeholder \${${kind}}`);
  });
}

/** One protocol client and its declared transport; tool calls are never retried by this host. */
export class McpClient {
  private readonly client: Client;
  private closed = false;
  readonly server: McpServer;

  private constructor(client: Client, server: McpServer) {
    this.client = client;
    this.server = server;
    client.onclose = () => { this.closed = true; };
  }

  static async start(server: McpServer, settings: Record<string, string>, authProvider?: OAuthClientProvider): Promise<McpClient> {
    let transport: Transport;
    if (!("command" in server)) {
      const options = { authProvider, fetch: connectorFetch(server.url), requestInit: { headers: Object.fromEntries(Object.entries(server.headers).map(([key, value]) => [key, filled(value, server.root, settings)])) } };
      transport = server.type === "http" ? new StreamableHTTPClientTransport(new URL(server.url), options) : new SSEClientTransport(new URL(server.url), options);
    } else {
      const local = server;
      const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? server.root };
      for (const [key, value] of Object.entries(local.env)) env[key] = filled(value, server.root, settings);
      const stdio = new StdioClientTransport({ command: filled(local.command, server.root, settings), args: local.args.map((arg) => filled(arg, server.root, settings)), cwd: server.root, env, stderr: "pipe" });
      stdio.stderr?.on("data", () => undefined);
      transport = stdio;
    }
    const client = new McpClient(new Client({ name: "RAQS Studio", version: "1" }), structuredClone(server));
    try {
      await client.client.connect(transport, { timeout: START_MS });
      return client;
    } catch (error) {
      await client.close().catch(() => undefined);
      throw error;
    }
  }

  get alive(): boolean { return !this.closed; }

  async tools(signal?: AbortSignal): Promise<McpTool[]> {
    const found: McpTool[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.client.listTools(cursor ? { cursor } : {}, { timeout: CALL_MS, signal });
      found.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor && found.length < 500);
    return found;
  }

  async call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ text: string; isError: boolean }> {
    const result = await this.client.callTool({ name, arguments: args }, { timeout: CALL_MS, signal });
    const parts = result.content.map((part) => part.type === "text" ? part.text : `[${part.type} content not shown]`);
    if (!parts.length && result.structuredContent !== undefined) parts.push(JSON.stringify(result.structuredContent));
    return { text: parts.join("\n"), isError: Boolean(result.isError) };
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.client.close();
  }
}

type ConnectorConnection = { key: string; promise: Promise<McpClient> };

/** The MCP servers installed now, each started on first use for its exact configuration. */
export class McpConnectors {
  private readonly clients = new Map<string, ConnectorConnection>();
  private readonly servers: () => Promise<McpServer[]>;
  private readonly settings: PluginSettings;
  readonly authorization: ConnectorOAuth;
  private gatewayOrigin?: string;

  constructor(servers: () => Promise<McpServer[]>, settings: PluginSettings) {
    this.servers = servers;
    this.settings = settings;
    this.authorization = new ConnectorOAuth(settings, () => this.gatewayOrigin ? `${this.gatewayOrigin}/api/connectors/oauth/callback` : undefined);
  }

  setGatewayOrigin(origin?: string): void { this.gatewayOrigin = origin; }

  async server(id: string): Promise<McpServer & { plugin: string }> {
    const found = (await this.servers()).find((item) => item.id === id) as (McpServer & { plugin: string }) | undefined;
    if (!found) throw new Error(`No installed connector ${id}`);
    return found;
  }

  async client(id: string): Promise<McpClient> {
    const server = structuredClone(await this.server(id));
    const settings = this.settings.of(server.plugin);
    // An in-memory identity only: private settings and this digest never enter logs or API results.
    const key = createHash("sha256").update(JSON.stringify([
      server.id, server.plugin, server.name, server.provides, server.root, server.package_version, this.gatewayOrigin,
      "command" in server
        ? ["stdio", server.command, server.args, Object.entries(server.env).sort()]
        : [server.type, server.url, Object.entries(server.headers).sort()],
      Object.entries(settings).sort(),
    ])).digest("hex");
    const remote = !("command" in server);
    if (remote && this.authorization.view(server).state === "pending") throw new ConnectorSignInRequired(server.name);
    const running = this.clients.get(id);
    if (running?.key === key) {
      const client = await running.promise.catch((error: unknown) => { if (error instanceof ConnectorSignInRequired) throw error; return undefined; });
      if (this.clients.get(id) !== running) throw new Error("Connector connection was replaced or stopped.");
      if (remote && this.authorization.view(server).state === "pending") throw new ConnectorSignInRequired(server.name);
      if (client?.alive) return client;
    }
    const connection: ConnectorConnection = { key, promise: Promise.resolve().then(async () => {
      // Publish the replacement identity before awaiting an earlier start/close, so other callers
      // share it and a late earlier connection cannot be installed again.
      if (running) await running.promise.then((client) => client.close()).catch(() => undefined);
      if (this.clients.get(id) !== connection) throw new Error("Connector connection was replaced or stopped.");
      return await McpClient.start(server, settings, remote ? this.authorization.provider(server) : undefined);
    }).then(async (client) => {
      if (this.clients.get(id) !== connection) { await client.close(); throw new Error("Connector connection was replaced or stopped."); }
      if (remote && this.gatewayOrigin) this.authorization.connected(server);
      return client;
    }).catch((error: unknown) => {
      if (remote) {
        if (this.authorization.view(server).state === "pending") throw new ConnectorSignInRequired(server.name);
        throw new Error("The remote connector is unavailable; check its endpoint or sign-in from Plugins.");
      }
      throw error;
    }) };
    this.clients.set(id, connection);
    connection.promise.catch((error: unknown) => {
      if (this.clients.get(id) === connection) this.clients.delete(id);
      if (error instanceof ConnectorSignInRequired) log.info("connector sign-in required", { connector: id });
      else log.warn("connector did not start", { connector: id, name: error instanceof Error ? error.name : "Error" });
    });
    return await connection.promise;
  }

  /** SDK protocol/auth failures stay behind one safe boundary, including calls on an already-connected transport. */
  async request<T>(id: string, use: (client: McpClient) => Promise<T>, signal?: AbortSignal): Promise<T> {
    let server: McpServer = await this.server(id);
    try {
      const client = await this.client(id);
      server = client.server;
      if (!("command" in server) && this.authorization.view(server).state === "pending") throw new ConnectorSignInRequired(server.name);
      return await use(client);
    } catch (error) {
      if (error instanceof ConnectorVersionChanged || signal?.aborted || "command" in server) throw error;
      if (this.authorization.view(server).state === "pending") throw new ConnectorSignInRequired(server.name);
      log.warn("remote connector request failed", { connector: id, name: error instanceof Error ? error.name : "Error" });
      throw new Error("The remote connector did not complete this request; check its source address or sign-in from Plugins.");
    }
  }

  async authStatus(id: string) { return this.authorization.view(await this.server(id)); }

  async authorize(id: string) {
    const server = await this.server(id);
    if ("command" in server) throw new Error("This local connector uses its installed settings.");
    await this.stop([id]);
    this.authorization.begin(server);
    try { await this.client(id); }
    catch (error) { if (!(error instanceof ConnectorSignInRequired)) throw error; }
    return this.authorization.view(server);
  }

  async finishAuthorization(params: URLSearchParams): Promise<void> {
    const server = (await this.servers()).find((item) => this.authorization.matches(item, params.get("state") ?? ""));
    if (!server || "command" in server) throw new Error("Connector sign-in is stale or already used; start again from Plugins.");
    await this.authorization.finish(server, params);
  }

  async signOut(id: string) {
    await this.server(id);
    await this.stop([id]);
    this.authorization.clear(id);
    return await this.authStatus(id);
  }

  /** Stop the servers of connectors no longer installed, or all of them. */
  async stop(ids?: readonly string[]): Promise<void> {
    const stopped: Promise<void>[] = [];
    for (const [id, connection] of this.clients) {
      if (ids && !ids.includes(id)) continue;
      this.clients.delete(id);
      stopped.push(connection.promise.then((running) => running.close()).catch(() => undefined));
    }
    await Promise.all(stopped);
  }
}
