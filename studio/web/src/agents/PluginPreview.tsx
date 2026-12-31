// Inspect the incoming package, not a similarly named asset already in the workspace.
import { ConnectorSignIn } from "./ConnectorSignIn.tsx";
import { AgentDefinition } from "../assets/AgentDefinition.tsx";
import { MethodContent, type MethodDefinition } from "../assets/MethodView.tsx";
import { SkillFiles } from "../assets/SkillFiles.tsx";
import { get } from "../api.ts";
import { useViewState } from "../ui/viewState.ts";
import { navigate } from "../router.ts";
import { learning } from "../i18n/learning.ts";

const copy = learning.plugin;

type PluginView = { pending?: string; error?: unknown; notice?: string; exporting: boolean; opened?: string; item?: string };
export const usePluginView = () => useViewState<PluginView>("plugin-page", () => ({ exporting: false }));

/** Agent surfaces reveal the same package manager; the package owns its removal and acknowledgement. */
export function useOpenPlugin() {
  const [, setView] = usePluginView();
  return (id: string) => {
    setView((previous) => ({ ...previous, opened: id, item: undefined }));
    navigate({ page: "agents", params: { tab: "plugins" } });
  };
}

export type PluginConnector = { id: string; server: string; provides: string } & ({ type?: "stdio"; command: string; args: string[]; env: Record<string, string> } | { type: "http" | "sse"; url: string; headers: Record<string, string> });
export type PluginItem = { id: string; name: string; description: string; version: string | null; skills: string[]; agents: string[]; methods?: string[]; mcp?: PluginConnector[]; examples: string[]; format?: "standard" | "raqs" };
export const installedPluginQuery = get<{ plugins: PluginItem[] }>("/api/packages/plugins");

export function pluginContentsLabel(plugin: { agents: unknown[]; skills: unknown[]; methods?: unknown[]; mcp?: unknown[] }) {
  return [{ size: plugin.agents.length, name: copy.agents }, { size: plugin.skills.length, name: copy.skills }, { size: plugin.methods?.length ?? 0, name: copy.methods }, { size: plugin.mcp?.length ?? 0, name: copy.connectors }]
    .filter(({ size }) => size > 0).map(({ size, name }) => name(size)).join(" · ") || copy.noComponents;
}

export type PluginPreview = {
  id: string;
  name: string;
  description?: string;
  version?: string;
  skills: { id: string; name: string; kind: string; scope: string; content?: Record<string, unknown> }[];
  agents: { id: string; name: string; summary: string; content?: Record<string, unknown> }[];
  mounts: Record<string, string[]>;
  connectors: Record<string, string[]>;
  replaces: string[];
  examples?: string[];
  /** Custom methods for any study, checked by the engine at installation (platform design §56). */
  methods?: (MethodDefinition & { id: string })[];
  /** MCP servers it runs on this computer, as it will run them, and the settings they ask for. */
  mcp?: PluginConnector[];
  user_config?: Record<string, { description: string; sensitive: boolean; required: boolean }>;
  /** Parts of Claude's plugin format left out here, and why (hooks are never run). */
  not_installed?: { part: string; why: string }[];
};

export function PluginConnectorDetails({ connector, installed = false }: { connector: PluginConnector; installed?: boolean }) {
  const local = "command" in connector;
  return <section className="plugin-connector-definition stack" aria-label={copy.connector(connector.server)}>
    <div className="plugin-preview-heading"><h3>{connector.server}</h3><p>{connector.provides}</p></div>
    <p className="faint">{local ? installed ? copy.startsLocally : copy.willRunLocally : installed ? copy.reachesRemote : copy.remotePreview}{copy.outside}</p>
    {local ? <>
      <dl className="facts compact"><dt>{copy.command}</dt><dd><code>{connector.command}</code></dd>{connector.args.length ? <><dt>{copy.arguments}</dt><dd><pre className="code-block">{JSON.stringify(connector.args, null, 2)}</pre></dd></> : null}</dl>
      {Object.keys(connector.env).length ? <div className="row wrap"><span className="faint">{copy.environment}</span>{Object.keys(connector.env).map((name) => <code className="badge" key={name}>{name}</code>)}</div> : null}
    </> : <>
      <dl className="facts compact"><dt>{copy.sourceAddress}</dt><dd><code>{connector.url}</code></dd><dt>{copy.connection}</dt><dd>{connector.type === "sse" ? copy.legacySse : "HTTP"}</dd></dl>
      {Object.keys(connector.headers).length ? <p className="faint">{copy.configuredInputs(Object.keys(connector.headers).join(", "))}</p> : null}
      {installed ? <ConnectorSignIn key={connector.id} connector={connector.id} /> : <p className="faint">{copy.signInAfterInstall}</p>}
    </>}
  </section>;
}

export function PluginPreviewContent({ preview, identity }: { preview: PluginPreview; identity: string }) {
  const [selected, setSelected] = useViewState(`plugin-preview-item:${identity}`, () => preview.skills[0] ? `skill:${preview.skills[0].id}` : preview.agents[0] ? `agent:${preview.agents[0].id}` : preview.methods?.[0] ? `method:${preview.methods[0].id}` : preview.mcp?.[0] ? `connector:${preview.mcp[0].id}` : "");
  const skill = preview.skills.find((item) => `skill:${item.id}` === selected);
  const agent = preview.agents.find((item) => `agent:${item.id}` === selected);
  const method = (preview.methods ?? []).find((item) => `method:${item.id}` === selected);
  const connector = (preview.mcp ?? []).find((item) => `connector:${item.id}` === selected);
  if (!preview.agents.length && !preview.skills.length && !preview.methods?.length && !preview.mcp?.length) return <p className="faint">{copy.nothingToInspect}</p>;

  return <section className="plugin-preview-content" aria-label={copy.contents}>
    <div className="field">
      <label htmlFor={`preview-item-${identity}`}>{copy.inspect}</label>
      <select id={`preview-item-${identity}`} className="input" value={selected} onChange={(event) => setSelected(event.target.value)}>
        {preview.skills.length ? <optgroup label={copy.skillsGroup}>{preview.skills.map((item) => <option key={item.id} value={`skill:${item.id}`}>{item.name}</option>)}</optgroup> : null}
        {preview.agents.length ? <optgroup label={copy.agentsGroup}>{preview.agents.map((item) => <option key={item.id} value={`agent:${item.id}`}>{item.name}</option>)}</optgroup> : null}
        {preview.methods?.length ? <optgroup label={copy.methodsGroup}>{preview.methods.map((item) => <option key={item.id} value={`method:${item.id}`}>{item.name}</option>)}</optgroup> : null}
        {preview.mcp?.length ? <optgroup label={copy.connectorsGroup}>{preview.mcp.map((item) => <option key={item.id} value={`connector:${item.id}`}>{item.server}</option>)}</optgroup> : null}
      </select>
    </div>
    {skill ? <div className="skill-compact">
      <div className="plugin-preview-heading"><h3>{skill.name}</h3><p>{skill.scope}</p></div>
      {skill.content ? <SkillFiles identity={`${identity}:${skill.id}`} content={skill.content} title={skill.name} compact /> : <p className="faint">{copy.reopenFiles}</p>}
    </div> : agent ? <div className="plugin-agent-preview">
      <div className="plugin-preview-heading"><h3>{agent.name}</h3><p>{agent.summary}</p></div>
      {agent.content ? <AgentDefinition name={agent.name} content={agent.content} showSummary={false} /> : <p className="faint">{copy.reopenDefinition}</p>}
    </div> : method ? <div className="plugin-method-preview"><MethodContent identity={`preview:${identity}:${method.id}`} method={method} preview /></div> : connector ? <PluginConnectorDetails connector={connector} /> : null}
  </section>;
}
