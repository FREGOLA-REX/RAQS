// Connectors an agent can be given: plugins' outside services here; data sources are on the Data page (§169) and listed
// here only as a reference.
import { get } from "../api.ts";
import { pageLink } from "../router.ts";
import { Card, Details, ErrorNote, Spinner, useLoad } from "../ui/kit.tsx";
import { useViewState } from "../ui/viewState.ts";
import { Icon } from "../ui/icons.tsx";
import type { Organization } from "./Organization.tsx";
import { installedPluginQuery, PluginConnectorDetails } from "./PluginPreview.tsx";
import { common } from "../i18n/common.ts";
import { learning } from "../i18n/learning.ts";
import { localizeAgentName, localizeConnectorName } from "../ui/builtinAgents.ts";

type View = { connectors?: Record<string, boolean> };
const copy = learning.connectors;

export function Connectors() {
  const organization = useLoad(get<Organization>("/api/organization"), []);
  const plugins = useLoad(installedPluginQuery, []);
  const [view, setView] = useViewState<View>("connector-page", () => ({}));
  const usedBy = (connector: string) => {
    if (!organization.value) return organization.error ? copy.accessUnreadable : copy.readingAccess;
    const names = organization.value.nodes
      .filter((node) => !node.serves && node.connectors.some((item) => item.id === connector))
      .map((node) => localizeAgentName(node.id, node.name));
    return names.length ? copy.availableTo(names.join(learning.list.comma)) : copy.notMounted;
  };
  return <div className="connector-layout stack">
    {organization.error ? <div className="stack connector-read-error"><ErrorNote error={organization.error} /><div className="row"><span className="faint">{organization.value ? copy.lastAccess : copy.accessUnknown}</span><button className="button secondary small" disabled={organization.loading} onClick={organization.reload}>{organization.loading ? common.actions.retrying : copy.retryAccess}</button></div></div> : null}
    <Card title={copy.pluginConnectors} className="plugin-connectors" actions={<a className="link-button" {...pageLink({ page: "agents", params: { tab: "plugins" } })}>{copy.managePlugins} <Icon name="open" size={12} /></a>}>
      {plugins.error ? <div className="stack"><ErrorNote error={plugins.error} /><div className="row wrap"><span className="faint">{plugins.value ? copy.lastPluginConnectors : copy.pluginConnectorsUnreadable}</span><button className="button secondary small" disabled={plugins.loading} onClick={plugins.reload}>{plugins.loading ? common.actions.retrying : copy.retryPluginConnectors}</button></div></div> : null}
      {plugins.loading && !plugins.value ? <div className="row faint" role="status"><Spinner />{copy.readingPluginConnectors}</div> : null}
      {plugins.value && !plugins.value.plugins.some((plugin) => plugin.mcp?.length) ? <p className="faint">{copy.noPluginConnectors}</p> : null}
      {(plugins.value?.plugins ?? []).flatMap((plugin) => (plugin.mcp ?? []).map((connector) => <Details key={`${plugin.id}:${connector.id}`} title={connector.server} open={view.connectors?.[connector.id] ?? false} onOpenChange={(open) => setView((previous) => ({ ...previous, connectors: { ...previous.connectors, [connector.id]: open } }))}>
        <div className="plugin-connector-reading stack">
          <p className="faint">{copy.fromPlugin(plugin.name)}</p>
          <p className="faint">{usedBy(connector.id)}</p>
          {organization.value ? <div className="row wrap">{organization.value.nodes.filter((node) => !node.serves && node.connectors.some((item) => item.id === connector.id)).map((node) => <a className="link-button" key={node.id} {...pageLink({ page: "agent", params: { id: node.id } })}>{localizeAgentName(node.id, node.name)} <Icon name="open" size={12} /></a>)}</div> : null}
          <PluginConnectorDetails connector={connector} installed />
        </div>
      </Details>))}
    </Card>
    {/* Data sources live on the Data page (§169); here they are a reference, and mounting them on agents is unchanged. */}
    <Card title={copy.dataSources} actions={<a className="link-button" {...pageLink({ page: "data", params: {} })}>{copy.manageInData} <Icon name="open" size={12} /></a>}>
      {(["simulated-market", "a-share-market", "ths-market", "web"] as const).map((id) => <div key={id} className="row between data-source-reference"><span className="list-title">{localizeConnectorName(id)}</span><span className="faint">{usedBy(id)}</span></div>)}
    </Card>
    <div className="faint">{copy.managedIn}<a className="link-button" {...pageLink({ page: "agents", params: {} }, true)}>{copy.organization}</a>{copy.managedInAfter}</div>
  </div>;
}
