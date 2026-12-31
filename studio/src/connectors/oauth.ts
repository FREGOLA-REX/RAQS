// One connector's OAuth session, held by Studio; the SDK owns discovery, PKCE, issuer binding and token exchange.
import { randomBytes } from "node:crypto";
import { auth, type FetchLike, type OAuthClientProvider, type OAuthDiscoveryState, type StoredOAuthClientInformation, type StoredOAuthTokens } from "@modelcontextprotocol/client";
import type { McpServer, PluginSettings } from "./mcp.ts";

type Remote = Extract<McpServer, { url: string }>;
export type ConnectorAuthorizationRecord = {
  endpoint: string;
  callback: string;
  client?: StoredOAuthClientInformation;
  tokens?: StoredOAuthTokens;
  verifier?: string;
  discovery?: OAuthDiscoveryState;
  anonymous?: boolean;
  pending?: { state: string; expires: number; url?: string; used?: boolean };
};
const PENDING_MS = 10 * 60_000;
const freshState = () => ({ state: randomBytes(32).toString("hex"), expires: Date.now() + PENDING_MS });

/** The SDK may log OAuth errors. Keep private server descriptions out of that boundary, not out of source results. */
export function connectorFetch(resource: string): FetchLike {
  const original = new URL(resource);
  return async (input, init) => {
    const url = new URL(input);
    const headersIn = new Headers(init?.headers);
    const body = init?.body;
    const form = body instanceof URLSearchParams || headersIn.get("Content-Type")?.includes("application/x-www-form-urlencoded");
    let rpc = false;
    if (typeof body === "string") { try { rpc = JSON.parse(body)?.jsonrpc === "2.0"; } catch { /* Not a protocol message. */ } }
    // Legacy SSE posts RPC messages to a separate endpoint; OAuth forms can share an origin or even a path.
    const resourceRequest = !form && (rpc || url.origin === original.origin && url.pathname === original.pathname && body == null);
    let response: Response;
    try { response = await fetch(input, init); }
    catch (error) {
      if (resourceRequest || init?.signal?.aborted) throw error;
      throw new Error("Connector authorization network request failed");
    }
    if (resourceRequest || response.ok) return response;
    let errorBody: unknown;
    try { errorBody = await response.json(); } catch { /* The private error body is deliberately not forwarded. */ }
    const codes = new Set(["invalid_request", "invalid_client", "invalid_grant", "unauthorized_client", "unsupported_grant_type", "invalid_scope", "server_error", "temporarily_unavailable", "invalid_token", "insufficient_scope", "access_denied", "unsupported_response_type"]);
    const proposed = errorBody && typeof errorBody === "object" ? (errorBody as { error?: unknown }).error : undefined;
    const error = typeof proposed === "string" && codes.has(proposed) ? proposed : "server_error";
    const headers = new Headers(response.headers);
    headers.set("Content-Type", "application/json"); headers.delete("Content-Length"); headers.delete("Content-Encoding");
    return new Response(JSON.stringify({ error, error_description: "Connector authorization request was refused" }), { status: response.status, headers });
  };
}

export class ConnectorSignInRequired extends Error {
  constructor(name: string) { super(`Sign in to ${name} from Plugins before using this connector.`); this.name = "ConnectorSignInRequired"; }
}

export class ConnectorOAuth {
  private readonly settings: PluginSettings;
  private readonly epochs = new Map<string, number>();
  private readonly callback: () => string | undefined;
  constructor(settings: PluginSettings, callback: () => string | undefined) { this.settings = settings; this.callback = callback; }

  private record(server: Remote): ConnectorAuthorizationRecord {
    const callback = this.callback();
    const kept = this.settings.authorization(server.id);
    return callback && kept?.endpoint === server.url && kept.callback === callback ? kept : { endpoint: server.url, callback: callback ?? "" };
  }
  private save(server: Remote, change: (record: ConnectorAuthorizationRecord) => ConnectorAuthorizationRecord): void {
    this.settings.saveAuthorization(server.id, change(this.record(server)));
  }

  view(server: McpServer) {
    if ("command" in server) return { connector: server.id, state: "not_required" as const };
    const record = this.record(server), pending = record.pending;
    const state = pending?.url && pending.expires > Date.now() ? "pending" : record.tokens?.access_token ? "signed_in" : record.anonymous ? "not_required" : "signed_out";
    return { connector: server.id, endpoint: server.url, state, ...(state === "pending" && !pending!.used ? { authorization_url: pending!.url } : {}) };
  }
  begin(server: Remote): void {
    if (!this.callback()) throw new Error("Open the local application before signing in to a connector.");
    this.epochs.set(server.id, (this.epochs.get(server.id) ?? 0) + 1);
    this.save(server, ({ verifier: _verifier, discovery: _discovery, ...record }) => ({ ...record, anonymous: false, pending: freshState() }));
  }
  connected(server: Remote): void {
    this.save(server, ({ pending: _pending, verifier: _verifier, ...record }) => ({ ...record, anonymous: !record.tokens?.access_token }));
  }
  clear(id: string): void { this.epochs.set(id, (this.epochs.get(id) ?? 0) + 1); this.settings.saveAuthorization(id, undefined); }
  matches(server: McpServer, state: string): server is Remote {
    if ("command" in server || !state) return false;
    const pending = this.record(server).pending;
    return Boolean(pending && !pending.used && pending.expires > Date.now() && pending.state === state);
  }

  provider(server: Remote): OAuthClientProvider | undefined {
    const callback = this.callback();
    if (!callback) return undefined;
    const epoch = this.epochs.get(server.id) ?? 0;
    const current = () => this.record(server);
    const save = (change: (record: ConnectorAuthorizationRecord) => ConnectorAuthorizationRecord) => {
      if ((this.epochs.get(server.id) ?? 0) !== epoch || this.callback() !== callback) throw new Error("Connector sign-in changed while authorization was running.");
      this.save(server, change);
    };
    return {
      redirectUrl: callback,
      clientMetadata: { client_name: "RAQS Studio", redirect_uris: [callback], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" },
      state: () => {
        const kept = current().pending;
        if (kept && !kept.used && kept.expires > Date.now()) return kept.state;
        const pending = freshState(); save((record) => ({ ...record, pending })); return pending.state;
      },
      clientInformation: () => current().client,
      saveClientInformation: (client) => save((record) => ({ ...record, client })),
      tokens: () => current().tokens,
      saveTokens: (tokens) => save((record) => ({ ...record, tokens })),
      saveCodeVerifier: (verifier) => save((record) => ({ ...record, verifier })),
      codeVerifier: () => { const value = current().verifier; if (!value) throw new Error("Connector sign-in expired; start again from Plugins."); return value; },
      redirectToAuthorization: (url) => {
        const loopback = url.hostname === "localhost" || /^127(?:\.[0-9]{1,3}){3}$/.test(url.hostname) || url.hostname === "[::1]";
        if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) || url.username || url.password) throw new Error("The connector supplied an unsupported sign-in address.");
        save((record) => ({ ...record, pending: { ...(record.pending ?? freshState()), url: url.href } }));
      },
      discoveryState: () => current().discovery,
      saveDiscoveryState: (discovery) => save((record) => ({ ...record, discovery })),
      invalidateCredentials: (scope) => save((record) => {
        if (scope === "all") return { endpoint: record.endpoint, callback: record.callback };
        const next = { ...record };
        if (scope === "client") delete next.client;
        if (scope === "tokens") delete next.tokens;
        if (scope === "verifier") delete next.verifier;
        if (scope === "discovery") delete next.discovery;
        return next;
      }),
    };
  }

  async finish(server: Remote, params: URLSearchParams): Promise<void> {
    if (!this.matches(server, params.get("state") ?? "")) throw new Error("Connector sign-in is stale or already used; start again from Plugins.");
    const state = params.get("state")!;
    this.save(server, (record) => ({ ...record, pending: { ...record.pending!, used: true } }));
    try {
      if (params.has("error") || !params.get("code")) throw new Error("Authorization was not granted");
      const provider = this.provider(server)!;
      const result = await auth(provider, { serverUrl: server.url, fetchFn: connectorFetch(server.url), authorizationCode: params.get("code")!, ...(params.has("iss") ? { iss: params.get("iss")! } : {}) });
      if (result !== "AUTHORIZED" || this.record(server).pending?.state !== state) throw new Error("Authorization did not complete");
      this.connected(server);
    } catch {
      if (this.record(server).pending?.state === state) this.save(server, ({ pending: _pending, verifier: _verifier, ...record }) => record);
      throw new Error("Connector sign-in was not completed; start again from Plugins.");
    }
  }
}
