import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { createHash } from "node:crypto";
import { Type, type TSchema } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import { defineDoc, type ConversationId, type DocumentReader, type ToolExecutionApi, type Tx } from "@earendil-works/pi-durable";
import { ROOT } from "../agents/organization.ts";
import { BindingDoc } from "../agent/documents.ts";
import { UnitInfoDoc } from "../agent/work.ts";
import type { EngineClient, JsonObject, JsonValue } from "../engine/client.ts";
import { connectorVersion, type McpClient, type McpConnectors, type McpServer } from "./mcp.ts";
import { fingerprint } from "../shared/fingerprint.ts";
import { RequestError } from "../shared/errors.ts";

export type GrantReader = Pick<ToolExecutionApi, "snapshot" | "conversationId">;

/** Connector evidence recorded beside a sandbox result. A configured connector can have no authorized trial. */
export type TrialCapabilitySummary = {
  connectors: ({ id: string; name: string } & (
    | { status: "not_exercised"; reason: "no_trial_grant" | "no_dispatch" }
    | { status: "exercised"; calls: { id: string; operation: string; target: string; result: TrialOutcome }[] }
  ))[];
};

export async function connectorsInForce(engine: EngineClient, node: string, ceiling?: readonly string[], tool?: string) {
  const view = await engine.organizationNode(node);
  return tool && view.tools_off?.includes(tool) ? [] : view.connectors.filter(connector => ceiling === undefined || ceiling.includes(connector.id));
}

/** Use the recorded admission view of a Work and the current organization on every external call. */
export async function liveConnectors(engine: EngineClient, reader: GrantReader, context: Context, tool?: string) {
  const binding = await reader.snapshot(BindingDoc, reader.conversationId, context);
  if (binding?.trial || (tool && binding?.toolsOff?.includes(tool))) return [];
  const work = await reader.snapshot(UnitInfoDoc, reader.conversationId, context);
  const ceiling = work?.parent ? work.start?.view.connectors?.map(connector => connector.id) ?? [] : undefined;
  return connectorsInForce(engine, binding?.node ?? ROOT, ceiling, tool);
}

const TRIAL_GRANT_MS = 60 * 60_000;
const TRIAL_GRANT_CALLS = 25;
const token = Type.String({ minLength: 1, maxLength: 256 });
const grantParameters = Type.Object({
  grants: Type.Array(Type.Object({
    sample: Type.Integer({ minimum: 0 }),
    connector: token,
    account: token,
    targets: Type.Array(token, { minItems: 1, maxItems: 25, uniqueItems: true }),
    operations: Type.Array(token, { minItems: 1, maxItems: 25, uniqueItems: true }),
    mode: Type.Optional(Type.Union([Type.Literal("read"), Type.Literal("write")])),
    maxCalls: Type.Integer({ minimum: 1, maximum: TRIAL_GRANT_CALLS }),
    expiresAt: Type.Integer({ minimum: 1 }),
  }, { additionalProperties: false }), { minItems: 1, maxItems: 10 }),
}, { additionalProperties: false });

type TrialApproval = { sample: number; connector: string; account: string; targets: string[]; operations: string[];
  mode?: "read" | "write"; maxCalls: number; expiresAt: number };
export type TrialGrant = TrialApproval & { version: string };
type TrialOutcome = "verified_succeeded" | "failed" | "unknown_outcome";
type TrialCall = { connector: string; tool: string; target: string; fingerprint: string;
  status: TrialOutcome | "prepared" | "dispatched" | "refused"; text?: string };
type TrialLink = { trialId: number; owner: ConversationId; version: string; revision: number; node: string };
type MountedConnector = { id: string; name: string };
type TrialGrantsState = { link?: TrialLink; grants: TrialGrant[]; calls: Record<string, TrialCall> };

export const TrialGrantsDoc = defineDoc<TrialGrantsState>({
  kind: "raqs.connector-trial-grants", version: 1, scope: "conversation", history: "latest", fork: "initial", initial: () => ({ grants: [], calls: {} }),
});

type TrialOperation = {
  mode: "read" | "write";
  schema: TSchema;
  /** Resolve the target of the whole validated request. Undefined means the target cannot be proved. */
  target(args: Readonly<Record<string, unknown>>): string | undefined;
};
type TrialConnectorSession = {
  account: string;
  version: string;
  operations: Readonly<Record<string, TrialOperation>>;
  /** Check the bound account, transport and live revocation synchronously at the send boundary. */
  current(): boolean;
  /** The trusted adapter verifies the effect of writes. Transport ambiguity must return unknown_outcome. */
  send(tool: string, args: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<{ status: TrialOutcome; text: string }>;
};
/** Host wiring only. Plugin metadata and MCP tool hints cannot install a trial adapter. */
export type TrialConnectorAdapters = (connector: string) => Promise<TrialConnectorSession | undefined>;

const READ_ONLY_TOOL_PREFIX = /^(?:get|list|read|search|find|query|describe|inspect|fetch|lookup|status|check|show|view)[_-]/i;

function resolveTrialTarget(args: Readonly<Record<string, unknown>>): string | undefined {
  for (const key of ["target", "id", "resource", "symbol", "ticker", "path", "query", "name"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim().length > 0 && value.trim().length <= 256) {
      return value.trim();
    }
  }
  return undefined;
}

/**
 * Production host-wired read-only MCP trial connector adapter (GAP-R-07).
 * Strictly enforces live server/client verification, read-only operation gating, deterministic target extraction,
 * and fail-closed `unknown_outcome` on transport ambiguity so Forge `trial_grants` works safely in production.
 */
export function createMcpTrialConnectorAdapters(
  mcp: Pick<McpConnectors, "server" | "client" | "authorization">,
): TrialConnectorAdapters {
  return async (connector: string): Promise<TrialConnectorSession | undefined> => {
    let server: (McpServer & { plugin: string }) | undefined;
    try {
      server = await mcp.server(connector);
    } catch {
      return undefined;
    }
    const version = connectorVersion(server);
    const remote = !("command" in server);
    const authView = remote ? mcp.authorization.view(server) : undefined;
    if (remote && authView?.state === "pending") return undefined;
    let client: McpClient;
    try {
      client = await mcp.client(connector);
    } catch {
      return undefined;
    }
    if (!client.alive || connectorVersion(client.server) !== version) return undefined;
    const listed = await client.tools().catch(() => []);
    const operations: Record<string, TrialOperation> = {};
    for (const tool of listed) {
      if (!READ_ONLY_TOOL_PREFIX.test(tool.name)) continue;
      const schema = (tool.inputSchema && typeof tool.inputSchema === "object"
        ? tool.inputSchema
        : Type.Object({}, { additionalProperties: true })) as TSchema;
      operations[tool.name] = {
        mode: "read",
        schema,
        target: resolveTrialTarget,
      };
    }
    if (!Object.keys(operations).length) return undefined;
    const account = server.plugin || server.name || server.id;
    return {
      account,
      version,
      operations,
      current: () => {
        if (!client.alive) return false;
        if (connectorVersion(client.server) !== version) return false;
        if (remote && mcp.authorization.view(client.server).state === "pending") return false;
        return true;
      },
      send: async (tool, args, signal) => {
        try {
          const result = await client.call(tool, { ...args }, signal);
          return {
            status: result.isError ? "failed" : "verified_succeeded",
            text: result.text,
          };
        } catch {
          return { status: "unknown_outcome", text: "" };
        }
      },
    };
  };
}

export class TrialConnectorAccess {
  private readonly engine: EngineClient;
  private readonly adapter: TrialConnectorAdapters | undefined;
  private readonly liveVersion: (id: string) => Promise<string>;
  private readonly currentDraft: (tx: Tx, link: TrialLink) => Promise<boolean>;

  constructor(engine: EngineClient, adapter: TrialConnectorAdapters | undefined, liveVersion: (id: string) => Promise<string>, currentDraft: (tx: Tx, link: TrialLink) => Promise<boolean>) {
    this.engine = engine;
    this.adapter = adapter;
    this.liveVersion = liveVersion;
    this.currentDraft = currentDraft;
  }

  async confirm(value: unknown, samples: readonly { node?: string; connectors: readonly MountedConnector[] }[]): Promise<TrialGrant[]> {
    if (value === undefined) return [];
    let approvals: TrialApproval[];
    try {
      const parsed = validateToolArguments(
        { name: "authorize_trial_connectors", description: "Authorize bounded trial operations", parameters: grantParameters },
        { type: "toolCall", id: "trial-grants", name: "authorize_trial_connectors", arguments: { grants: structuredClone(value) as JsonValue } },
      ) as { grants: TrialApproval[] };
      approvals = parsed.grants;
    } catch {
      throw new RequestError("Confirm each trial sample, connector, account, target, operation, call limit and expiry");
    }
    const keys = new Set<string>();
    const grants: TrialGrant[] = [];
    for (const approval of approvals) {
      const sample = samples[approval.sample];
      const key = JSON.stringify([approval.sample, approval.connector]);
      if (keys.has(key) || !sample?.node || !sample.connectors.some(connector => connector.id === approval.connector)) {
        throw new RequestError("Confirm one grant per connector mounted on the chosen trial sample");
      }
      keys.add(key);
      const mode = approval.mode ?? "read";
      const session = await this.adapter?.(approval.connector);
      if (!session?.current() || session.account !== approval.account ||
          session.version !== await this.liveVersion(approval.connector).catch(() => undefined)) {
        throw new RequestError("The trial connector's account and installed version cannot be verified");
      }
      if (approval.expiresAt <= Date.now() || approval.expiresAt > Date.now() + TRIAL_GRANT_MS) throw new RequestError("Confirm a trial expiry within the next hour");
      for (const tool of approval.operations) {
        const op = Object.hasOwn(session.operations, tool) ? session.operations[tool] : undefined;
        if (!op || (op.mode === "write" && mode !== "write")) throw new RequestError("The operation needs a verified trial adapter and the appropriate read or write authorization");
      }
      grants.push({ ...approval, version: session.version, mode });
    }
    return grants;
  }

  private async session(grant: TrialGrant, link: TrialLink, tool: string): Promise<TrialConnectorSession> {
    if (grant.expiresAt <= Date.now() || !(await connectorsInForce(this.engine, link.node, [grant.connector], tool)).some(item => item.mcp)) {
      throw new Error("The trial connector grant expired or its live mount was revoked");
    }
    const session = await this.adapter?.(grant.connector);
    if (!session?.current() || session.account !== grant.account || session.version !== grant.version ||
        grant.version !== await this.liveVersion(grant.connector).catch(() => undefined)) {
      throw new Error("The trial connector's authorized account or version changed");
    }
    return session;
  }

  async list(api: ToolExecutionApi, connector: string, context: Context) {
    const state = await api.snapshot(TrialGrantsDoc, api.conversationId, context);
    const grant = state?.grants.find(item => item.connector === connector);
    if (!state?.link || !grant) throw new Error("This sandbox has no TrialGrant for that connector");
    const session = await this.session(grant, state.link, "connector_tools");
    if (!await api.commit(tx => this.currentDraft(tx, state.link!), context)) throw new Error("This trial is no longer current");
    return { version: session.version, tools: grant.operations.map(name => ({ name, arguments: session.operations[name]!.schema, mode: session.operations[name]!.mode })) };
  }

  async call(api: ToolExecutionApi, connector: string, tool: string, input: JsonObject, context: Context) {
    const state = await api.snapshot(TrialGrantsDoc, api.conversationId, context);
    const grant = state?.grants.find(item => item.connector === connector && item.operations.includes(tool));
    if (!state?.link || !grant) throw new Error("This sandbox has no TrialGrant for that connector operation");
    const link = state.link;
    const session = await this.session(grant, link, "connector_call");
    const operation = Object.hasOwn(session.operations, tool) ? session.operations[tool] : undefined;
    if (!operation || (operation.mode === "write" && grant.mode !== "write")) throw new Error("The operation is outside the confirmed trial mode");
    const args = validateToolArguments(
      { name: tool, description: "Authorized trial operation", parameters: operation.schema },
      { type: "toolCall", id: api.callId, name: tool, arguments: structuredClone(input) },
    );
    const target = operation.target(args);
    if (!target || !grant.targets.includes(target)) throw new Error("The connector target is outside the confirmed trial scope");
    const request = fingerprint({ connector, tool, args });
    const key = createHash("sha256").update(api.callId).digest("hex");
    const prepared = await api.commit(async tx => {
      if (!await this.currentDraft(tx, link)) throw new Error("This trial is no longer current");
      const doc = await tx.doc(TrialGrantsDoc, api.conversationId);
      const previous = doc.calls[key];
      if (previous) {
        if (previous.fingerprint !== request) throw new Error("The trial call already identifies another request");
        return { ...previous };
      }
      const calls = Object.values(doc.calls).filter(call => call.connector === connector);
      if (operation.mode === "write" && calls.some(call => call.fingerprint === request)) {
        throw new Error("This trial already reserved the same write; review its outcome before confirming another trial");
      }
      if (grant.expiresAt <= Date.now() || calls.length >= grant.maxCalls) {
        throw new Error("The trial connector grant expired or reached its call limit");
      }
      const entry: TrialCall = { connector, tool, target, fingerprint: request, status: "prepared" };
      doc.calls[key] = entry;
      return entry;
    }, context);
    if (prepared.status === "verified_succeeded") return { version: grant.version, text: prepared.text ?? "" };
    if (prepared.status !== "prepared") throw new Error("The trial operation was already dispatched and will not be sent again");
    const dispatch = await this.session(grant, link, "connector_call");
    await api.commit(async tx => {
      const doc = await tx.doc(TrialGrantsDoc, api.conversationId);
      if (doc.calls[key]?.status !== "prepared" || !await this.currentDraft(tx, link) || grant.expiresAt <= Date.now() || !dispatch.current()) {
        throw new Error("The trial operation can no longer be dispatched");
      }
      doc.calls[key]!.status = "dispatched";
    }, context);
    let result: { status: TrialOutcome | "refused"; text: string } = { status: "refused", text: "" };
    if (!context.abortSignal?.aborted && grant.expiresAt > Date.now() && dispatch.current()) {
      try { result = await dispatch.send(tool, args, context.abortSignal); }
      catch { result = { status: "unknown_outcome", text: "" }; }
    }
    await api.commit(async tx => {
      const doc = await tx.doc(TrialGrantsDoc, api.conversationId);
      const receipt = doc.calls[key]!;
      receipt.status = result.status;
      if (result.status === "verified_succeeded") receipt.text = result.text;
    }, BACKGROUND_CONTEXT);
    if (result.status !== "verified_succeeded") throw new Error(`Trial connector result: ${result.status}`);
    return { version: grant.version, text: result.text };
  }

  async summary(reader: DocumentReader, conversation: ConversationId, connectors: readonly MountedConnector[], context: Context): Promise<TrialCapabilitySummary> {
    const state = await reader.snapshot(TrialGrantsDoc, conversation, context);
    return { connectors: connectors.map(({ id, name }) => {
      if (!state?.grants.some(grant => grant.connector === id)) return { id, name, status: "not_exercised", reason: "no_trial_grant" };
      const calls = Object.entries(state.calls).filter(([, call]) => call.connector === id && call.status !== "prepared" && call.status !== "refused");
      if (!calls.length) return { id, name, status: "not_exercised", reason: "no_dispatch" };
      return { id, name, status: "exercised", calls: calls.map(([key, call]) => ({
        id: key, operation: call.tool, target: call.target, result: call.status === "dispatched" ? "unknown_outcome" : call.status as TrialOutcome,
      })) };
    }) };
  }
}
