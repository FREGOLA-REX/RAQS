// One agent's workbench: skills, connectors, reporting lines, collaboration rules and model, with the
// library to mount from and an inspector for what is selected. The platform defines the structure; the user decides
// what is mounted. Changes apply from the next turn; work already running keeps what it started with.

import { type DragEvent, type ReactNode, useLayoutEffect, useState } from "react";
import { type ConversationSummary, get, patchQuery, type Provider, request } from "../api.ts";
import { CAPABILITY } from "../assets/content.ts";
import { type AssetStanding, type Lineage, LineageContent, LineageView } from "../assets/Lineage.tsx";
import { pageLink } from "../router.ts";
import { Icon } from "../ui/icons.tsx";
import { Card, ErrorNote, Page, Spinner, useLoad, when } from "../ui/kit.tsx";
import { modelLabel } from "../ui/names.ts";
import { useArrival, useLayoutMotion } from "../ui/motion.ts";
import { SkillView } from "../assets/SkillView.tsx";
import { Library, type Plugin } from "./Library.tsx";
import { useOpenPlugin } from "./PluginPreview.tsx";
import { UsageLine } from "../assets/Usage.tsx";
import { useViewState } from "../ui/viewState.ts";
import { ConversationOpeningFeedback, useNewConversation } from "../ui/NewConversation.tsx";
import { Collaboration } from "./Collaboration.tsx";
import { type AgentCard, BUILDER, below, DRAG, OrganizationFeedback, type OrganizationApi, type Shown, useOrganization } from "./Organization.tsx";
import { agents as copy } from "../i18n/agents.ts";
import { common } from "../i18n/common.ts";
import { confirmDialog } from "../ui/ConfirmDialog.tsx";
import { english } from "../i18n/words.ts";

const text = copy.workbench;

type Selection = { kind: "skill" | "connector" | "agent" | "model" | "together"; id: string };
type WorkbenchView = { error?: unknown; pending?: string; notice?: string; selected?: Selection; history: boolean; standing?: AssetStanding };

export function AgentWorkbench({ id, onConversations }: { id: string; onConversations(): void }) {
  const openPlugin = useOpenPlugin();
  const [view, setView] = useViewState<WorkbenchView>(`agent-page:${id}`, () => ({ history: false }));
  const opening = useNewConversation(`workbench:${id}`, onConversations);
  const { error, selected, history } = view;
  const setError = (error: unknown) => setView((previous) => ({ ...previous, error }));
  const setSelected = (selected: Selection | undefined) => setView((previous) => ({ ...previous, selected }));
  const setHistory = (history: boolean) => setView((previous) => ({ ...previous, history }));
  const org = useOrganization(setError);
  const rosterQuery = get<{ agents: AgentCard[] }>("/api/agents");
  const roster = useLoad(rosterQuery, []);
  // The conversations held with this agent, newest first: where its work with the user is.
  const talks = useLoad(get<{ conversations: ConversationSummary[] }>("/api/conversations"), []);
  const plugins = useLoad(get<{ plugins: Plugin[] }>("/api/packages/plugins"), []);
  const [over, setOver] = useState<string>();
  const value = org.value;
  const refreshStanding = (standing?: AssetStanding) => {
    if (standing) setView((previous) => ({ ...previous, standing }));
    org.reload(); roster.reload();
  };
  const motion = useLayoutMotion<HTMLElement>(value?.version);
  const arrival = useArrival<HTMLElement>(`${id}:${selected?.kind}:${selected?.id}`);
  useLayoutEffect(() => {
    const element = arrival.current;
    const viewport = element?.closest(".main");
    if (!selected || !element || !viewport) return;
    const detail = element.getBoundingClientRect(), frame = viewport.getBoundingClientRect();
    if (detail.top < frame.top || detail.bottom > frame.bottom) element.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "auto" });
  }, [id, selected]);
  if (!value) return org.error ? <AgentHistory id={id} org={org} onChange={refreshStanding} /> : <Spinner />;
  const node = value.nodes.find((item) => item.id === id);
  if (node?.serves) return <Page title={common.pages.agents}><Card title={text.yourOrganization}><p>{text.unavailable}</p><a className="button secondary small" {...pageLink({ page: "agents", params: {} })}>{text.openOrganization}</a></Card></Page>;
  if (!node || view.standing?.active === null) {
    return <AgentHistory id={id} org={org} inOrganization={Boolean(node)} onChange={refreshStanding} />;
  }
  const card = roster.value?.agents.find((item) => item.id === id);
  const root = node.id === value.root;
  const builder = node.id === BUILDER;
  // The Research Assistant can do everything the platform offers; Agent Builder builds agents and fetches no data.
  const capabilities = root ? ["research", "files", "delegate", "pages"] : builder ? ["delegate"] : (card?.capabilities ?? []);
  const capabilitiesKnown = root || builder || Boolean(card);
  const reports = value.nodes.filter((other) => !other.serves && other.parent === node.id);
  const above = new Set<string>();
  for (let parent = node.parent; parent; parent = value.nodes.find((other) => other.id === parent)?.parent ?? null) above.add(parent);
  const eligible = value.nodes.filter((other) => !other.serves && other.id !== node.id && other.id !== value.root && !above.has(other.id) && other.parent !== node.id);

  const plugin = plugins.value?.plugins.find((item) => item.agents.includes(node.id));
  const busy = Boolean(view.pending || org.busy || opening.busy);
  const act = async (pending: string, work: () => Promise<void>) => {
    if (busy) return;
    setView((previous) => ({ ...previous, pending, error: undefined, notice: undefined }));
    try { await work(); }
    catch (error) { setError(error); }
    finally { setView((previous) => ({ ...previous, pending: undefined })); }
  };
  // A retired agent stays at its address, shown as retired with the way back; its reports move up.
  const retire = async () => {
    if (busy) return;
    if (!(await confirmDialog(copy.shared.retireConfirm(node.name)))) return;
    await act(text.retiring(node.name), async () => {
      const standing = await request<AssetStanding>("POST", `/api/assets/${node.id}/retire`, { reason: english(copy).shared.retiredReason });
      patchQuery(get<Lineage>(`/api/assets/${node.id}/lineage`), (current) => ({ ...current, active: standing.active, versions: current.versions.map((version) => ({ ...version, active: version.version === standing.active })) }));
      refreshStanding(standing);
    });
  };
  const start = async () => {
    if (busy) return;
    await opening.start("/api/conversations", root ? {} : { title: node.name, agent: node.id }, text.creatingWith(node.name));
  };
  // Improving a roster agent starts Agent Builder bound to it and its current versions (platform design §197.14, §204).
  const improve = async () => {
    if (busy) return;
    await opening.start("/api/forge", { target: node.id }, text.openingBuilderFor(node.name));
  };
  // A branch takes only its own kind: a skill onto Skills, a connector onto Connectors, an agent onto Reports.
  const zone = (name: string, type: string, apply: (dropped: string) => void) => ({
    onDragOver: (event: DragEvent) => {
      if (!event.dataTransfer.types.includes(type)) return;
      event.preventDefault();
      setOver(name);
    },
    onDragLeave: () => setOver((current) => (current === name ? undefined : current)),
    onDrop: (event: DragEvent) => {
      event.preventDefault();
      setOver(undefined);
      const dropped = event.dataTransfer.getData(type);
      if (dropped) apply(dropped);
    },
  });

  return (
    <Page
      title={node.name}
      subtitle={
        <span className="row wrap" style={{ gap: 8 }}>
          <a className="link-button" {...pageLink({ page: "agents", params: {} })}>
            {copy.shared.organization}
          </a>
          {node.parent ? (
            <span className="faint">
              {text.reportsTo}{" "}
              <a className="link-button" {...pageLink({ page: "agent", params: { id: node.parent! } })}>
                {value.nodes.find((other) => other.id === node.parent)?.name}
              </a>
            </span>
          ) : root ? (
            <span className="faint">{text.root}</span>
          ) : (
            <span className="faint">{text.outside}</span>
          )}
          {node.built_in ? <span className="badge">{copy.shared.builtIn}</span> : null}
          {plugin ? <span className="badge">{copy.shared.fromThePlugin(plugin.name)}</span> : null}
        </span>
      }
      actions={
        <>
          {!builder ? (
            <button className="button secondary small" disabled={busy} onClick={() => void start()}>
              {copy.shared.startConversation}
            </button>
          ) : null}
          {!node.built_in && card ? (
            <button className="button secondary small" disabled={busy} onClick={() => void improve()}>
              {text.improve}
            </button>
          ) : null}
          {card ? (
            <button className="button quiet small" aria-pressed={history} onClick={() => setHistory(!history)}>
              {history ? copy.shared.hideHistory : copy.shared.history}
            </button>
          ) : null}
          {!node.built_in && node.in_structure ? (
            <button className="button quiet small" title={text.takeOutTitle} onClick={() => void org.takeOut(node.id)}>
              {copy.shared.takeOut}
            </button>
          ) : null}
          {plugin ? (
            <button className="button quiet small" disabled={busy} onClick={() => openPlugin(plugin.id)}>
              {text.managePlugin}
            </button>
          ) : !node.built_in ? (
            <button className="button quiet small danger" disabled={busy} onClick={() => void retire()}>
              {copy.shared.retire}
            </button>
          ) : null}
        </>
      }
    >
      <ErrorNote error={error} />
      <ConversationOpeningFeedback opening={opening} />
      {view.pending || view.notice ? <div className="faint" role="status" style={{ marginBottom: 8 }}>{view.pending ?? view.notice}</div> : null}
      <ErrorNote error={roster.error} />
      {roster.error ? <button className="button secondary small" onClick={roster.reload}>{text.retryDefinitions}</button> : null}
      {org.error ? <div className="stack"><ErrorNote error={org.error} /><div className="row wrap"><span className="faint">{copy.shared.lastOrganization}</span><button className="button secondary small" onClick={org.reload}>{copy.shared.retryOrganization}</button></div></div> : null}
      {card?.summary ? <p className="muted" style={{ marginTop: 0 }}>{card.summary}</p> : null}
      {card && (card.owns.length || card.instructions) ? (
        <details className="more agent-about">
          <summary>{text.about}</summary>
          <dl className="facts compact">
            {card.owns.length ? (
              <>
                <dt>{text.responsibilities}</dt>
                <dd><ul className="agent-responsibilities">{card.owns.map((text, index) => <li key={index}>{text}</li>)}</ul></dd>
              </>
            ) : null}
            {card.leavesToOthers?.length ? (
              <>
                <dt>{copy.shared.leavesToOthers}</dt>
                <dd><ul className="agent-responsibilities">{card.leavesToOthers.map((text, index) => <li key={index}>{text}</li>)}</ul></dd>
              </>
            ) : null}
            {card.instructions ? (
              <>
                <dt>{copy.shared.instructions}</dt>
                <dd className="source-text">{card.instructions}</dd>
              </>
            ) : null}
          </dl>
        </details>
      ) : null}
      {root ? <AssistantPlaybook onError={setError} /> : null}
      {card ? <UsageLine id={node.id} version={card.version} kind="agent" compact /> : null}
      {(() => {
        const mine = (talks.value?.conversations ?? []).filter((item) => (id === "research-assistant" ? item.agent === "copilot" : item.agent === id)).slice(0, 5);
        return mine.length && id !== "research-assistant" ? (
          <p className="faint" style={{ marginTop: -4 }}>
            {text.conversations}{" "}
            {mine.map((item, index) => (
              <span key={item.id}>
                {index ? " · " : ""}
                <a className="link-button" {...pageLink({ page: "conversation", params: { id: item.id } })}>
                  {item.title}
                </a>
              </span>
            ))}
          </p>
        ) : null;
      })()}
      {history && card ? (
        <Card title={copy.shared.history}>
          <LineageView id={node.id} retireNote={text.retireNote} onChange={refreshStanding} />
        </Card>
      ) : null}
      <OrganizationFeedback org={org} />
      <div className="workbench" aria-busy={org.busy}>
        <aside className="card workbench-library">
          <Library
            scope={`agent:${node.id}`}
            skills={value.skills}
            connectors={value.connectors}
            agents={value.nodes.filter((other) => !other.serves && other.id !== value.root && other.id !== node.id)}
            plugins={plugins.value?.plugins ?? []}
            mounted={(kind, item) => (kind === "skill" ? node.mounts.some((mount) => mount.id === item) : kind === "connector" ? node.connectors.some((connector) => connector.id === item) : value.nodes.find((other) => other.id === item)?.parent === node.id)}
            selected={(kind, item) => selected?.kind === kind && selected.id === item}
            onSelect={(kind, item) => setSelected({ kind, id: item })}
          />
        </aside>

        <section ref={motion} className="card workbench-tree" role="group" aria-label={text.whatItHas(node.name)}>
          <div className="workbench-root">
            <Icon name={root ? "spark" : "team"} size={16} />
            <span className="org-name">{node.name}</span>
          </div>
          <Branch
            name="skills"
            title={copy.shared.skillsTitle}
            icon="spark"
            over={over === "skills"}
            count={node.mounts.length}
            note={root ? <MountAll node={node} org={org} /> : null}
            add={value.skills.filter((skill) => !node.mounts.some((item) => item.id === skill.id)).map((skill) => ({ id: skill.id, label: skill.name }))}
            onAdd={(skill) => void org.mount(node.id, skill)}
            drop={zone("skills", DRAG.skill, (skill) => void org.mount(node.id, skill))}
          >
            {node.mounts.map((item) => (
              <Leaf key={item.id} label={item.name} {...(originText((item as { origin?: MountOrigin }).origin) ? { note: originText((item as { origin?: MountOrigin }).origin)! } : {})} active={selected?.kind === "skill" && selected.id === item.id} onSelect={() => setSelected({ kind: "skill", id: item.id })} onRemove={() => void org.unmount(node.id, item.id)} />
            ))}
          </Branch>
          <Branch
            name="connectors"
            title={copy.shared.connectorsTitle}
            icon="database"
            over={over === "connectors"}
            count={node.connectors.length}
            note={!capabilitiesKnown ? <span className="faint">{text.marketUnknown}</span> : !capabilities.includes("research") ? <span className="faint">{text.marketNeeds}</span> : null}
            add={value.connectors.filter((connector) => !node.connectors.some((item) => item.id === connector.id) && org.acceptsConnector(node.id, connector.id)).map((connector) => ({ id: connector.id, label: connector.name }))}
            onAdd={(connector) => void org.connect(node.id, connector, true)}
            drop={zone("connectors", DRAG.connector, (connector) => void org.connect(node.id, connector, true))}
          >
            {node.connectors.map((item) => (
              <Leaf key={item.id} label={item.name} {...(originText((item as { origin?: MountOrigin }).origin) ? { note: originText((item as { origin?: MountOrigin }).origin)! } : {})} active={selected?.kind === "connector" && selected.id === item.id} onSelect={() => setSelected({ kind: "connector", id: item.id })} onRemove={() => void org.connect(node.id, item.id, false)} />
            ))}
          </Branch>
          <Branch
            name="reports"
            title={copy.shared.agentsUnderIt}
            icon="team"
            over={over === "reports"}
            count={reports.length}
            note={!capabilitiesKnown ? <span className="faint">{text.delegateUnknown}</span> : !capabilities.includes("delegate") ? <span className="faint">{text.noDelegate}</span> : null}
            add={capabilities.includes("delegate") ? eligible.map((other) => ({ id: other.id, label: other.name })) : []}
            onAdd={(other) => void org.move(other, node.id)}
            drop={zone("reports", DRAG.agent, (other) => void org.move(other, node.id))}
          >
            {reports.map((other) => (
              <Leaf
                key={other.id}
                label={other.name}
                active={selected?.kind === "agent" && selected.id === other.id}
                onSelect={() => setSelected({ kind: "agent", id: other.id })}
                // Taking a report away moves it up to this agent's own manager, so everyone still reports to someone.
                {...(node.parent && other.id !== BUILDER ? { onRemove: () => void org.move(other.id, node.parent!) } : {})}
              />
            ))}
          </Branch>
          {node.hands_work || (!node.built_in && value.nodes.find((other) => other.id === node.parent)?.hands_work) ? (
            <Branch name="together" title={text.workingTogether} icon="arrow" count={undefined}>
              <Leaf label={node.hands_work ? text.handsOut : text.handoff} active={selected?.kind === "together"} onSelect={() => setSelected({ kind: "together", id: node.id })} />
            </Branch>
          ) : null}
          <Branch name="model" title={copy.shared.modelTitle} icon="gear" count={undefined}>
            <Leaf label={root || builder ? copy.shared.defaultModel : card?.model ? modelLabel(card.model) : copy.shared.defaultModel} active={selected?.kind === "model"} onSelect={() => setSelected({ kind: "model", id: node.id })} />
          </Branch>
        </section>

        <aside ref={arrival} className="card workbench-inspector">
          <Inspector selection={selected} node={node} org={org} agents={roster.value?.agents ?? []} plugins={plugins.value?.plugins ?? []} capabilities={capabilities} capabilitiesKnown={capabilitiesKnown} onError={setError} onChanged={(updated) => {
            if (updated) patchQuery(rosterQuery, (current) => ({ agents: current.agents.map((item) => item.id === updated.id ? { ...item, model: updated.model, version: updated.version } : item) }));
            roster.reload();
          }} />
        </aside>
      </div>
    </Page>
  );
}

/** An old address still names the same definition after retirement; its history owns reactivation. */
function AgentHistory({ id, org, inOrganization = false, onChange }: {
  id: string;
  org: OrganizationApi;
  inOrganization?: boolean;
  onChange(standing?: AssetStanding): void;
}) {
  const lineage = useLoad(get<Lineage>(`/api/assets/${id}/lineage`), [id]);
  const value = lineage.value;
  const status = value?.active
    ? inOrganization
      ? text.active
      : text.activeMissing
    : value?.versions.length
      ? text.retired
      : text.unpublished;
  return <Page title={value?.kind === "agent" ? value.name : common.pages.agent} subtitle={<a className="link-button" {...pageLink({ page: "agents", params: {} })}>{copy.shared.organization}</a>}>
    {org.error ? <div className="stack"><ErrorNote error={org.error} /><button className="button secondary small" disabled={org.busy} onClick={org.reload}>{copy.shared.retryOrganization}</button></div> : null}
    {!value ? <div className="stack"><ErrorNote error={lineage.error} />{lineage.loading ? <Spinner /> : <button className="button secondary small" onClick={lineage.reload}>{text.retryHistory}</button>}</div> : value.kind !== "agent" ? <div className="faint">{text.notAgent}</div> : <>
      <p className="muted">{status}</p>
      {value.active ? <button className="button secondary small" onClick={() => onChange({ active: value.active })}>{inOrganization ? copy.shared.openWorkbench : text.refreshOrganization}</button> : null}
      <Card title={copy.shared.history}><LineageContent key={id} id={id} lineage={lineage} onChange={onChange} /></Card>
    </>}
  </Page>;
}

function Branch({
  name,
  title,
  icon,
  count,
  over,
  note,
  add,
  onAdd,
  drop,
  children,
}: {
  name: string;
  title: string;
  icon: string;
  count: number | undefined;
  over?: boolean;
  note?: ReactNode;
  add?: { id: string; label: string }[];
  onAdd?(id: string): void;
  drop?: { onDragOver(event: DragEvent): void; onDragLeave(): void; onDrop(event: DragEvent): void };
  children: ReactNode;
}) {
  return (
    <div className={`workbench-branch${over ? " drop" : ""}`} role="group" aria-label={title} {...(drop ?? {})}>
      <div className="branch-head">
        <Icon name={icon} size={14} />
        <span>
          {title}
          {count !== undefined ? <span className="faint">{common.inBrackets(String(count))}</span> : null}
        </span>
        {add && add.length && onAdd ? (
          <select className="branch-add" value="" aria-label={text.addTo(title)} onChange={(event) => event.target.value && onAdd(event.target.value)}>
            <option value="">+</option>
            {add.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            ))}
          </select>
        ) : null}
      </div>
      <div className="branch-items" role="group" data-branch={name}>
        {children}
        {note ? <div className="branch-note">{note}</div> : null}
      </div>
    </div>
  );
}

type MountOrigin = { by: string; name?: string; at?: number };

/** Why an agent has what it has, in a few words: who mounted it and when. */
export function originText(origin: MountOrigin | undefined): string | undefined {
  if (!origin) return undefined;
  const at = origin.at ? ` · ${when(origin.at)}` : "";
  if (origin.by === "you") return copy.origin.byYou(at);
  if (origin.by === "plugin") return copy.origin.byPlugin(origin.name ?? "", at);
  if (origin.by === "learning") return copy.origin.learning(at);
  if (origin.by === "platform") return copy.origin.platform(at);
  if (origin.by === "every skill") return copy.origin.everySkill;
  return copy.origin.built;
}

function Leaf({ label, active, onSelect, onRemove, note }: { label: string; active: boolean; onSelect(): void; onRemove?(): void; note?: string }) {
  return (
    <div className={`leaf${active ? " active" : ""}`} data-motion-key={label}>
      <button className="leaf-label" aria-pressed={active} onClick={onSelect} title={note}>
        <span className="leaf-name">{label}</span>
        {note ? <span className="leaf-note">{note}</span> : null}
      </button>
      {onRemove ? (
        <button className="icon-button small leaf-remove" title={text.remove(label)} aria-label={text.remove(label)} onClick={onRemove}>
          <Icon name="close" size={12} />
        </button>
      ) : null}
    </div>
  );
}

function MountAll({ node, org }: { node: Shown; org: OrganizationApi }) {
  return (
    <label className="row faint" style={{ gap: 6 }}>
      <input type="checkbox" checked={node.mount_all} onChange={(event) => void org.mountAll(node, event.target.checked)} />
      {text.mountEvery}{node.mount_all && node.excluded.length ? text.keptOff(node.excluded.length) : ""}
    </label>
  );
}

/** What is selected: where it came from, what it holds, where else it is mounted, and the changes that apply to it. */
function Inspector({ selection, node, org, agents, plugins, capabilities, capabilitiesKnown, onError, onChanged }: { selection?: Selection; node: Shown; org: OrganizationApi; agents: AgentCard[]; plugins: Plugin[]; capabilities: string[]; capabilitiesKnown: boolean; onError(error: unknown): void; onChanged(card?: AgentCard): void }) {
  const value = org.value!;
  if (!selection) return <div className="faint">{text.selectHint}</div>;
  if (selection.kind === "skill") return <SkillDetails id={selection.id} node={node} org={org} plugins={plugins} />;
  if (selection.kind === "together") {
    return (
      <div className="stack">
        <div className="inspector-title">{text.workingTogether}</div>
        <Collaboration node={node} org={org} />
      </div>
    );
  }
  if (selection.kind === "connector") {
    const connector = value.connectors.find((item) => item.id === selection.id);
    if (!connector) return null;
    const mounted = node.connectors.some((item) => item.id === connector.id);
    return (
      <div className="stack">
        <div className="inspector-title">{connector.name}</div>
        <div className="muted">{connector.provides}</div>
        <div className="faint">{connector.mcp ? text.viaPlugin : connector.needs === "network" ? text.downloads : text.local}</div>
        <MountedOn nodes={value.nodes.filter((other) => !other.serves && other.connectors.some((item) => item.id === connector.id))} />
        {mounted ? (
          <button className="button secondary small" onClick={() => void org.connect(node.id, connector.id, false)}>
            {text.takeOff(node.name)}
          </button>
        ) : !capabilitiesKnown && !connector.mcp ? <div className="faint">{text.readBeforeData}</div> : connector.mcp || capabilities.includes("research") ? (
          <button className="button small" onClick={() => void org.connect(node.id, connector.id, true)}>
            {copy.shared.mountOn(node.name)}
          </button>
        ) : (
          <div className="faint">{text.cannotData(node.name)}</div>
        )}
      </div>
    );
  }
  if (selection.kind === "agent") {
    const other = value.nodes.find((item) => item.id === selection.id);
    if (!other) return null;
    const about = agents.find((item) => item.id === other.id);
    const parents = value.nodes.filter((item) => item.id !== other.id && !below(value.tree.nodes, other.id).has(item.id));
    return (
      <div className="stack">
        <div className="inspector-title">{other.name}</div>
        {about?.summary ? <div className="muted">{about.summary}</div> : null}
        {about ? (
          <div className="row wrap" style={{ gap: 6 }}>
            {about.capabilities.map((capability) => (
              <span key={capability} className="badge">
                {CAPABILITY[capability] ?? capability}
              </span>
            ))}
          </div>
        ) : null}
        <div className="faint">
          {copy.shared.skills(other.mounts.length)} · {copy.shared.connectors(other.connectors.length)}
        </div>
        {other.id !== value.root ? (
          <div className="field">
            <label>{copy.shared.reportsTo}</label>
            <select className="input" value={other.parent ?? ""} onChange={(event) => event.target.value !== other.parent && void org.move(other.id, event.target.value)}>
              {parents.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          </div>
        ) : null}
        <a className="button secondary small" {...pageLink({ page: "agent", params: { id: other.id } })}>
          {text.openIts}
        </a>
      </div>
    );
  }
  return <ModelDetails node={node} card={agents.find((item) => item.id === node.id)} root={node.id === value.root || node.id === BUILDER} onError={onError} onChanged={onChanged} blocked={org.busy} />;
}

function MountedOn({ nodes }: { nodes: Shown[] }) {
  return (
    <div className="stack" style={{ gap: 4 }}>
      <span className="faint">{nodes.length ? text.mountedOnSome : text.mountedOnNone}</span>
      {nodes.map((other) => (
        <a key={other.id} className="link-button" style={{ textAlign: "left" }} {...pageLink({ page: "agent", params: { id: other.id } })}>
          {other.name}
        </a>
      ))}
    </div>
  );
}

function SkillDetails({ id, node, org }: { id: string; node: Shown; org: OrganizationApi; plugins: Plugin[] }) {
  const mounted = node.mounts.some((item) => item.id === id);
  return (
    <SkillView
      key={id}
      id={id}
      compact
      actions={
        mounted ? (
          <button className="button secondary small" disabled={org.busy || Boolean(org.error)} onClick={() => void org.unmount(node.id, id)}>
            {text.takeOff(node.name)}
          </button>
        ) : (
          <button className="button small" disabled={org.busy || Boolean(org.error)} onClick={() => void org.mount(node.id, id)}>
            {copy.shared.mountOn(node.name)}
          </button>
        )
      }
    />
  );
}

/** The model an agent's new conversations and work start on; each conversation can still switch its own. */
function ModelDetails({ node, card, root, onError, onChanged, blocked }: { node: Shown; card?: AgentCard; root: boolean; onError(error: unknown): void; onChanged(card?: AgentCard): void; blocked: boolean }) {
  const providers = useLoad(get<{ providers: Provider[] }>("/api/auth"), []);
  const [view, setView] = useViewState<WorkbenchView>(`agent-page:${node.id}`, () => ({ history: false }));
  if (root) {
    return (
      <div className="stack">
        <div className="inspector-title">{copy.shared.modelTitle}</div>
        <div className="muted">{copy.model.rootNote(node.name)}</div>
        <a className="button secondary small" {...pageLink({ page: "settings", params: {} })}>
          {common.kit.openSettings}
        </a>
      </div>
    );
  }
  if (!card) return <div className="stack"><span className="faint">{copy.model.readFirst}</span><button className="button secondary small" onClick={() => onChanged()}>{copy.model.retryDefinition}</button></div>;
  const options = (providers.value?.providers ?? []).filter((provider) => provider.signedIn).flatMap((provider) => provider.models.map((model) => ({ value: `${provider.id}/${model.id}`, label: model.name })));
  const current = card?.model ? `${card.model.provider}/${card.model.modelId}` : "";
  const change = async (next: string) => {
    if (view.pending || blocked || providers.error) return;
    setView((previous) => ({ ...previous, pending: copy.model.saving(node.name), notice: undefined }));
    onError(undefined);
    try {
      const [provider, ...rest] = next.split("/");
      const updated = await request<AgentCard | null>("PUT", `/api/agents/${node.id}/model`, next ? { provider, modelId: rest.join("/"), thinking: card?.model?.thinking ?? "high" } : { default: true });
      if (!updated) throw new Error(copy.model.gone);
      onChanged(updated);
      setView((previous) => ({ ...previous, notice: copy.model.saved(node.name) }));
    } catch (failure) {
      onError(failure);
    } finally {
      setView((previous) => ({ ...previous, pending: undefined }));
    }
  };
  return (
    <div className="stack">
      <div className="inspector-title">{copy.shared.modelTitle}</div>
      <div className="muted">{copy.model.note(node.name)}</div>
      <ErrorNote error={providers.error} />
      {providers.error ? <button className="button secondary small" onClick={providers.reload}>{copy.model.retryChoices}</button> : null}
      <select className="input" aria-label={copy.model.modelFor(node.name)} disabled={Boolean(view.pending || blocked || providers.error || providers.loading && !providers.value)} value={current} onChange={(event) => void change(event.target.value)}>
        <option value="">{copy.shared.defaultModel}</option>
        {current && !options.some((option) => option.value === current) ? <option value={current}>{copy.model.current(modelLabel(card.model!))}</option> : null}
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </div>
  );
}

/** The Research Assistant's Playbook: its standing practices beside the platform's role, which learning improves and
 * you adopt. Read here, with its versions and where each came from. */
function AssistantPlaybook({ onError }: { onError(error: unknown): void }) {
  const id = "playbook-research-assistant";
  const found = useLoad(get<{ active: string | null; versions: { active: boolean; asset: { content: { instructions?: string } } }[] }>(`/api/assets/${id}`), []);
  const [history, setHistory] = useState(false);
  const instructions = found.value?.versions.find((version) => version.active)?.asset.content.instructions;
  return (
    <details className="more agent-about">
      <summary>{instructions ? copy.playbook.title : copy.playbook.titleNone}</summary>
      {instructions ? (
        <>
          <div className="source-text">{instructions}</div>
          <button className="button quiet small" aria-pressed={history} onClick={() => setHistory(!history)}>
            {history ? copy.playbook.hideVersions : copy.playbook.versions}
          </button>
          {history ? <LineageView id={id} onChange={() => found.reload()} /> : null}
        </>
      ) : (
        <div className="faint">{copy.playbook.empty}</div>
      )}
    </details>
  );
}
