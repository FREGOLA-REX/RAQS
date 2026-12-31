// The user's agent organization: who hands work to whom, drawn as a tree, and what each agent has mounted. Selecting an
// agent shows it in an inspector beside the tree with labeled actions; opening it goes to its page. Dragging a skill or
// a connector onto an agent mounts it and dragging an agent onto another moves it under that one; every change is in
// force for the next turn, while work already running keeps what it started with. The inspector and the agent's page
// make the same changes without a pointer.

import { type DragEvent, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type ConversationSummary, get, request } from "../api.ts";
import { SkillView } from "../assets/SkillView.tsx";
import { Versions } from "../assets/Versions.tsx";
import { navigate, pageLink, useRoute } from "../router.ts";
import { AgentAvatar } from "../chat/Work.tsx";
import { Icon } from "../ui/icons.tsx";
import { Card, Details, ErrorNote, Spinner, useLoad } from "../ui/kit.tsx";
import { useViewState } from "../ui/viewState.ts";
import { connectorList, modelLabel, ORIGINS } from "../ui/names.ts";
import { localizeAgentName, localizeAgentRole, localizeAgentScope, localizeConnectorName, localizeConnectorProvides } from "../ui/builtinAgents.ts";
import { useArrival, useLayoutMotion } from "../ui/motion.ts";
import { UsageLine } from "../assets/Usage.tsx";
import { Collaboration } from "./Collaboration.tsx";
import { Library, type Plugin } from "./Library.tsx";
import { useOpenPlugin } from "./PluginPreview.tsx";
import { agents as copy } from "../i18n/agents.ts";
import { common } from "../i18n/common.ts";
import { english } from "../i18n/words.ts";
import { confirmDialog } from "../ui/ConfirmDialog.tsx";
import { wave3 } from "../i18n/wave3.ts";

const text = copy.organization;

/** A reporting line's handoff: what the agent above hands over with the work, and what comes back. */
export type Handoff = { brief: string; returns: string };
/** What a member owns in the organization and what it leaves to others. */
export type Role = { owns: string[]; notOwns: string[] };
export type TreeNode = { parent: string | null; role?: Role | null; mounts: string[]; connectors?: string[]; mount_all?: boolean; excluded?: string[]; routing?: string; handoff?: Handoff | null; gate_reports?: boolean };
export type Shown = {
  id: string;
  name: string;
  built_in: boolean;
  parent: string | null;
  children: string[];
  /** False for an adopted agent out of the structure: on the roster, handed no work. */
  in_structure: boolean;
  /** A platform agent every agent calls through a tool (the Planner): outside the structure, never moved into it. */
  serves: boolean;
  role: Role | null;
  mount_all: boolean;
  excluded: string[];
  mounts: { id: string; name: string; kind: string }[];
  /** The plugins it is attached to (§210.1): their skills and plugin agents reach it as the plugin's. */
  plugins?: { id: string; name: string }[];
  connectors: { id: string; name: string }[];
  /** Whether it can hand work to others, and so keep routing for it. */
  hands_work: boolean;
  /** Whether this node's subtree is protected by gate_reports (GAP-R-05). */
  gate_reports?: boolean;
  /** How an adopted agent came to be: the kind of origin of its first version. */
  origin?: keyof typeof ORIGINS;
  /** Whether it has routing; the routing itself is the agents' to read (platform design §40.1). */
  routes: boolean;
  /** What adopted learned changes did to its routing, in one sentence each, newest first. */
  decisions: { effect: string; at: number }[];
  handoff: Handoff | null;
};
export type Skill = { id: string; name: string; kind: string; scope: string };
export type Connector = { id: string; name: string; provides: string; needs: string | null; mcp?: boolean };
export type Organization = { version: string | null; root: string; nodes: Shown[]; skills: Skill[]; plugins?: { id: string; name: string; skills: string[]; agents?: string[] }[]; connectors: Connector[]; tree: { nodes: Record<string, TreeNode> } };
export type AgentCard = { id: string; name: string; summary: string; owns: string[]; leavesToOthers?: string[]; instructions?: string; capabilities: string[]; version: string; model?: { provider: string; modelId: string; thinking: string } };

export const DRAG = { skill: "application/x-raqs-skill", agent: "application/x-raqs-agent", connector: "application/x-raqs-connector" } as const;
export const BUILDER = "agent-builder";

/** Every node under `id`, so a move never puts an agent under its own report. */
export function below(nodes: Record<string, TreeNode>, id: string): Set<string> {
  const found = new Set<string>();
  const visit = (parent: string) => {
    for (const [name, node] of Object.entries(nodes)) {
      if (node.parent === parent && !found.has(name)) {
        found.add(name);
        visit(name);
      }
    }
  };
  visit(id);
  return found;
}

/** Localize built-in platform / Quant IC agent names, role scopes, and built-in connector labels from one shared catalog (RAQS-U04 / RAQS-UX-002). */
function localizeOrganization(raw: Organization | undefined): Organization | undefined {
  if (!raw) return undefined;
  return {
    ...raw,
    nodes: raw.nodes.map((node) => ({
      ...node,
      name: localizeAgentName(node.id, node.name),
      role: localizeAgentScope(node.id, node.role),
      connectors: node.connectors.map((c) => ({ ...c, name: localizeConnectorName(c.id, c.name) })),
    })),
    connectors: raw.connectors.map((c) => ({
      ...c,
      name: localizeConnectorName(c.id, c.name),
      provides: localizeConnectorProvides(c.id, c.provides),
    })),
  };
}

/** The organization and the user's changes to it: each change is a new version, in force from the next turn. */
export function useOrganization(onError: (error: unknown) => void) {
  const organization = useLoad(get<Organization>("/api/organization"), []);
  const roster = useLoad(get<{ agents: AgentCard[] }>("/api/agents"), []);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string>();
  const value = useMemo(() => localizeOrganization(organization.value), [organization.value]);
  /** Whether the change went in. */
  /** `reason` names the change in the given words: the notice shows it in the viewer's language, the version keeps it
   * in English like every record agents read (§239). */
  const change = async (
    reason: (words: typeof text) => string,
    edit: (nodes: Record<string, TreeNode>) => void,
    englishReasonOverride?: string,
  ): Promise<boolean> => {
    if (!value || busy) return false;
    const nodes = structuredClone(value.tree.nodes);
    edit(nodes);
    onError(undefined);
    setNotice(undefined);
    setBusy(true);
    try {
      organization.set(
        await request<Organization>("PUT", "/api/organization", {
          tree: { nodes },
          parent_version: value.version,
          reason: englishReasonOverride ?? reason(english(copy).organization),
        }),
      );
      setNotice(reason(text));
      return true;
    } catch (failure) {
      const rawDetail = failure instanceof Error ? failure.message : String(failure);
      const isPydanticGateError =
        rawDetail.includes("validation error for Tree") ||
        rawDetail.includes("cannot gate reports") ||
        rawDetail.includes("errors.pydantic.dev");
      const detail = isPydanticGateError ? wave3.organization.invalidSubtreeGateError : rawDetail;
      onError(new Error(text.couldNotUpdate(reason(text), detail)));
      organization.reload();
      return false;
    } finally {
      setBusy(false);
    }
  };
  const nameOf = (id: string) => value?.nodes.find((node) => node.id === id)?.name ?? value?.skills.find((skill) => skill.id === id)?.name ?? value?.plugins?.find((plugin) => plugin.id === id)?.name ?? id;
  const acceptsConnector = (id: string, connector: string) => {
    const source = value?.connectors.find((item) => item.id === connector);
    return id !== BUILDER && Boolean(source) && (source?.mcp === true || id === value?.root || Boolean(roster.value?.agents.find((agent) => agent.id === id)?.capabilities.includes("research")));
  };
  return {
    value,
    error: organization.error,
    busy,
    notice,
    reload: organization.reload,
    acceptsConnector,
    mount: (node: string, skill: string) =>
      change((text) =>text.mounted(nameOf(skill), nameOf(node)), (nodes) => {
        const entry = nodes[node]!;
        if (entry.mount_all) entry.excluded = (entry.excluded ?? []).filter((item) => item !== skill);
        else if (!entry.mounts.includes(skill)) entry.mounts = [...entry.mounts, skill];
      }),
    unmount: (node: string, skill: string) =>
      change((text) =>text.tookOff(nameOf(skill), nameOf(node)), (nodes) => {
        const entry = nodes[node]!;
        if (entry.mount_all) entry.excluded = [...new Set([...(entry.excluded ?? []), skill])];
        else entry.mounts = entry.mounts.filter((item) => item !== skill);
      }),
    /** Attach a plugin to a member or detach it (§210.1): the attachment is the record, and its skills and plugin agents
     * follow the plugin's versions. */
    attach: (node: string, plugin: string, on: boolean) =>
      change((text) =>on ? text.attached(nameOf(plugin), nameOf(node)) : text.detached(nameOf(plugin), nameOf(node)), (nodes) => {
        const entry = nodes[node]!;
        entry.mounts = on ? [...new Set([...entry.mounts, plugin])] : entry.mounts.filter((item) => item !== plugin);
      }),
    connect: (node: string, connector: string, on: boolean) => {
      if (on && !acceptsConnector(node, connector)) { onError(new Error(text.needsResearch(nameOf(node)))); return Promise.resolve(false); }
      return change((text) =>on ? text.connectorMounted(connector, nameOf(node)) : text.connectorTookOff(connector, nameOf(node)), (nodes) => {
        const entry = nodes[node]!;
        const current = entry.connectors ?? [];
        entry.connectors = on ? [...new Set([...current, connector])] : current.filter((item) => item !== connector);
      });
    },
    move: (node: string, parent: string) => {
      if (value && (node === parent || below(value.tree.nodes, node).has(parent))) return onError(new Error(text.selfReport));
      const out = value?.tree.nodes[node]?.parent === null;
      return change((text) =>out ? text.broughtIn(nameOf(node), nameOf(parent)) : text.moved(nameOf(node), nameOf(parent)), (nodes) => {
        nodes[node]!.parent = parent;
      });
    },
    /** Out of the structure: it stays on the roster with what it has; the agents under it move up a level, and the
     * handoff on its line goes with the line (History brings it back). */
    takeOut: (node: string) =>
      change((text) =>text.tookOut(nameOf(node), Boolean(value?.tree.nodes[node]?.handoff)), (nodes) => {
        const above = nodes[node]!.parent;
        for (const entry of Object.values(nodes)) if (entry.parent === node) entry.parent = above;
        Object.assign(nodes[node]!, { parent: null, handoff: null });
      }),
    setRole: (node: string, role: Role) =>
      change((text) =>text.setRole(nameOf(node)), (nodes) => {
        nodes[node]!.role = role;
      }),
    setHandoff: (node: string, handoff: Handoff) => {
      const parent = value?.tree.nodes[node]?.parent;
      return change((text) =>text.setHandoff(parent ? nameOf(parent) : text.itsManager, nameOf(node)), (nodes) => {
        nodes[node]!.handoff = handoff.brief || handoff.returns ? handoff : null;
      });
    },
    mountAll: (node: Shown, on: boolean) =>
      change((text) =>on ? text.mountAllOn : text.mountAllOff, (nodes) => {
        const entry = nodes[node.id]!;
        // Switching either way keeps what is mounted now; only how the list is kept changes.
        if (on) Object.assign(entry, { mount_all: true, excluded: value!.skills.filter((skill) => !node.mounts.some((item) => item.id === skill.id)).map((skill) => skill.id), mounts: [] });
        else Object.assign(entry, { mount_all: false, excluded: [], mounts: node.mounts.map((item) => item.id) });
      }),
    setGateReports: (node: Shown, on: boolean) =>
      change(
        () => (on ? wave3.organization.gateReportsEnabled(node.name) : wave3.organization.gateReportsDisabled(node.name)),
        (nodes) => {
          const entry = nodes[node.id]!;
          if (on) entry.gate_reports = true;
          else delete entry.gate_reports;
        },
        on
          ? english(wave3).organization.gateReportsEnabled(node.name)
          : english(wave3).organization.gateReportsDisabled(node.name),
      ),
  };
}

export type OrganizationApi = ReturnType<typeof useOrganization>;

/** Who uses a plugin (§210.1): the Research Assistant always, and each member attached to it, which can be detached;
 * another member in the structure can be attached. A member's use of the plugin's connectors is its own mount. */
export function PluginUsers({ plugin, connectors = [], onError }: { plugin: string; connectors?: string[]; onError(error: unknown): void }) {
  const org = useOrganization(onError);
  const [chosen, setChosen] = useState("");
  const value = org.value;
  if (!value) return org.error ? <ErrorNote error={org.error} /> : <Spinner />;
  const attached = value.nodes.filter((node) => node.plugins?.some((item) => item.id === plugin));
  const candidates = value.nodes.filter((node) => !node.built_in && !node.serves && node.in_structure && !attached.includes(node));
  const lacking = (node: Shown) => connectors.filter((id) => !node.connectors.some((item) => item.id === id));
  return <div className="stack plugin-users" aria-label={text.whoUses}>
    <div className="faint">{text.usedBy}</div>
    <div className="row"><Icon name="person" size={15} /><span>{copy.shared.researchAssistant}</span><span className="faint">{text.offeredEvery}</span></div>
    {attached.map((node) => (
      <div key={node.id} className="row wrap">
        <Icon name="person" size={15} />
        <span>{node.name}</span>
        {lacking(node).length ? <span className="faint">{text.connectorNotMounted(lacking(node).join(copy.shared.comma))}</span> : null}
        <button className="button quiet small" disabled={org.busy} onClick={() => void org.attach(node.id, plugin, false)}>{text.detach}</button>
      </div>
    ))}
    {candidates.length ? (
      <div className="row">
        <select className="input" value={chosen} aria-label={text.attachLabel} onChange={(event) => setChosen(event.target.value)}>
          <option value="">{text.attachTo}</option>
          {candidates.map((node) => <option key={node.id} value={node.id}>{node.name}</option>)}
        </select>
        <button className="button secondary small" disabled={!chosen || org.busy} onClick={async () => { if (await org.attach(chosen, plugin, true)) setChosen(""); }}>{text.attach}</button>
      </div>
    ) : null}
    <OrganizationFeedback org={org} />
  </div>;
}

export function OrganizationFeedback({ org }: { org: OrganizationApi }) {
  return <div className="organization-feedback" role="status" aria-live="polite">
    {org.busy ? <span className="row"><Spinner />{text.updating}</span> : org.notice ? <span key={org.notice} className="change-confirmed"><Icon name="check" size={14} />{org.notice}</span> : null}
  </div>;
}

/** Accept a drop of a skill, a connector or an agent onto `node`, and apply it. */
export function dropOn(org: OrganizationApi, node: Shown, event: DragEvent, onError: (error: unknown) => void) {
  event.preventDefault();
  const skill = event.dataTransfer.getData(DRAG.skill);
  const connector = event.dataTransfer.getData(DRAG.connector);
  if (node.id === BUILDER && (skill || connector)) return onError(new Error(copy.shared.builderNoSkills));
  if (skill) return void org.mount(node.id, skill);
  if (connector) {
    return void org.connect(node.id, connector, true);
  }
  const agent = event.dataTransfer.getData(DRAG.agent);
  if (agent && agent !== node.id) void org.move(agent, node.id);
}

const dragged = (event: DragEvent) => Object.values(DRAG).some((type) => event.dataTransfer.types.includes(type));

/** What an agent is for, in a line: built-in platform and Quant IC roles from one localized catalog, user agents by summary. */
function roleOf(node: Shown, root: string, card: AgentCard | undefined): string {
  if (node.id === root) return text.rootRole;
  if (node.id === BUILDER) return text.builderRole;
  return localizeAgentRole(node.id, card?.summary ?? "");
}

/** The organization as a tree beside a fixed inspector for the agent selected (the Research Assistant to begin with):
 * what it is, whom it reports to and who reports to it, what it has, its recent conversations, and what you can do with
 * it. Cards take drops of skills, connectors and agents from the library below the inspector. Building a new agent is
 * the page's own action, in its title bar. */
export function OrgChart({ onStart, onError, starting = false }: { onStart(node: Shown): void; onError(error: unknown): void; starting?: boolean }) {
  useRoute();
  const fragment = location.hash;
  let requestedSkill: string | undefined;
  try { const address = decodeURIComponent(fragment.slice(1)); if (address.startsWith("mount-skill:")) requestedSkill = address.slice(12); } catch { /* An unrelated or malformed fragment changes no configuration. */ }
  const chartId = useId();
  const org = useOrganization(onError);
  const [target, setTarget] = useState<string>();
  const [outTarget, setOutTarget] = useState(false);
  const [history, setHistory] = useViewState("organization:history", () => false);
  const [selected, setSelected] = useViewState<string | undefined>("organization:selected", () => undefined);
  const [opened, setOpened] = useViewState<{ kind: "skill" | "connector"; id: string } | undefined>("organization:preview", () => undefined);
  const locatedSkill = useRef<string | undefined>(undefined);
  const availableSkill = requestedSkill !== undefined && Boolean(org.value?.skills.some(skill => skill.id === requestedSkill));
  useLayoutEffect(() => {
    if (requestedSkill === undefined) { locatedSkill.current = undefined; return; }
    if (!org.value) return;
    const identity = `${fragment}:${availableSkill}`;
    if (locatedSkill.current === identity) return;
    locatedSkill.current = identity;
    setOpened(availableSkill ? { kind: "skill", id: requestedSkill } : undefined);
  }, [fragment, requestedSkill, availableSkill, Boolean(org.value), setOpened]);
  const [pan, setPan] = useViewState("organization:pan", () => -1);
  const [edges, setEdges] = useState({ left: false, right: false });
  const libraryDetails = useRef<HTMLElement>(null);
  const libraryOpener = useRef<HTMLElement | null>(null);
  const side = useRef<HTMLDivElement>(null);
  const inspect = (id: string) => {
    setSelected(id);
    requestAnimationFrame(() => {
      const panel = side.current;
      if (!panel || getComputedStyle(panel).position !== "static") return;
      panel.focus({ preventScroll: true });
      panel.scrollIntoView({ block: "start", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
    });
  };
  useLayoutEffect(() => {
    const panel = side.current;
    if (!panel) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      const available = Math.max(220, window.innerHeight - Math.max(16, panel.getBoundingClientRect().top) - 16);
      panel.style.setProperty("--panel-space", `${available}px`);
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(measure); };
    const layout = new ResizeObserver(schedule);
    if (panel.parentElement) layout.observe(panel.parentElement);
    if (panel.parentElement?.parentElement) layout.observe(panel.parentElement.parentElement);
    window.addEventListener("resize", schedule);
    window.addEventListener("scroll", schedule, true);
    measure();
    return () => { cancelAnimationFrame(frame); layout.disconnect(); window.removeEventListener("resize", schedule); window.removeEventListener("scroll", schedule, true); };
  }, [Boolean(org.value)]);
  useEffect(() => {
    if (!opened && (requestedSkill === undefined || !org.value)) return;
    const frame = requestAnimationFrame(() => {
      const panel = libraryDetails.current;
      if (requestedSkill !== undefined && (!opened || (opened.kind === "skill" && opened.id === requestedSkill))) {
        // A new target or control chosen by the reader takes priority over delayed arrival focus.
        const focused = document.activeElement;
        if (focused instanceof HTMLElement && focused.matches("button, a, input, select, textarea, [contenteditable=true]") && !panel?.contains(focused)) return;
        const heading = panel?.querySelector<HTMLElement>("h2");
        if (heading) { heading.tabIndex = -1; heading.focus({ preventScroll: true }); }
      }
      panel?.scrollIntoView({ block: "nearest", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
    });
    return () => cancelAnimationFrame(frame);
  }, [opened?.kind, opened?.id, requestedSkill, availableSkill, Boolean(org.value)]);
  const closeLibraryItem = () => {
    setOpened(undefined);
    if (requestedSkill !== undefined) navigate({ page: "agents", params: {} }, true);
    requestAnimationFrame(() => {
      if (libraryOpener.current?.isConnected) libraryOpener.current.focus();
      else document.querySelector<HTMLInputElement>(".library input")?.focus();
    });
  };
  const plugins = useLoad(get<{ plugins: Plugin[] }>("/api/packages/plugins"), []);
  const activity = useLoad(get<WorkActivity>("/api/agents/activity"), []);
  const roster = useLoad(get<{ agents: AgentCard[] }>("/api/agents"), []);
  const value = org.value;
  const motion = useLayoutMotion<HTMLDivElement>(value?.version);
  const updateEdges = () => {
    const box = motion.current;
    if (!box) return;
    const next = { left: box.scrollLeft > 1, right: box.scrollWidth - box.clientWidth - box.scrollLeft > 1 };
    setEdges((previous) => previous.left === next.left && previous.right === next.right ? previous : next);
    setPan(previous => previous === box.scrollLeft ? previous : box.scrollLeft);
  };
  useLayoutEffect(() => {
    const box = motion.current;
    if (!box) return;
    if (pan < 0) {
      if (box.scrollWidth > box.clientWidth) {
        box.scrollLeft = Math.round((box.scrollWidth - box.clientWidth) / 2);
      }
    } else {
      box.scrollLeft = pan;
    }
    // Restore or center once when the organization returns; later scrolling and resizing belong to the reader.
  }, [Boolean(value)]);
  useLayoutEffect(() => {
    const box = motion.current;
    if (!box) return;
    const size = new ResizeObserver(updateEdges);
    size.observe(box);
    const tree = box.querySelector(".org-chart");
    if (tree) size.observe(tree);
    updateEdges();
    return () => size.disconnect();
  }, [Boolean(value), value?.version]);
  if (!value) return org.error ? <div className="stack"><ErrorNote error={org.error} /><button className="button secondary small" onClick={org.reload}>{copy.shared.retryOrganization}</button></div> : <Spinner />;
  // Platform services keep their runtime identities but are not part of the user's agent roster.
  const visibleNodes = value.nodes.filter((node) => !node.serves);
  const byId = new Map(visibleNodes.map((node) => [node.id, node]));
  const pluginOf = (id: string) => plugins.value?.plugins.find((plugin) => plugin.agents.includes(id));
  const chosen = byId.get(selected ?? "") ?? byId.get(value.root)!;
  const openedItem = opened?.kind === "skill" ? value.skills.find((item) => item.id === opened.id) : value.connectors.find((item) => item.id === opened?.id);
  const isMounted = (kind: "skill" | "connector", id: string) => (kind === "skill" ? chosen.mounts : chosen.connectors).some((item) => item.id === id);

  const branch = (id: string) => {
    const node = byId.get(id);
    if (!node) return null;
    const movable = node.id !== value.root && !node.serves;
    const reports = visibleNodes.filter((other) => other.parent === node.id);
    const role = roleOf(node, value.root, roster.value?.agents.find((item) => item.id === node.id));
    const working = Boolean(activity.value?.nodes[node.id]?.working);
    return (
      <li key={node.id}>
        <div
          className={`org-card${node.id === value.root ? " root" : ""}${working ? " working" : ""}${target === node.id ? " drop" : ""}${chosen.id === node.id ? " selected" : ""}`}
          data-motion-key={node.id}
          draggable={movable}
          onDragStart={(event) => movable && event.dataTransfer.setData(DRAG.agent, node.id)}
          onDragOver={(event) => {
            if (!dragged(event) || node.serves) return;
            if (node.id === BUILDER && [DRAG.skill, DRAG.connector].some((type) => event.dataTransfer.types.includes(type))) return;
            // The browser exposes the dragged id only on drop; connect validates its exact source then.
            event.preventDefault();
            setTarget(node.id);
          }}
          onDragLeave={() => setTarget((current) => (current === node.id ? undefined : current))}
          onDrop={(event) => {
            setTarget(undefined);
            dropOn(org, node, event, onError);
          }}
          onClick={(event) => {
            if ((event.target as HTMLElement).closest("button, a")) return;
            inspect(node.id);
          }}
          title={text.cardTitle(node.name)}
        >
          <div className="org-card-head">
            <AgentAvatar id={node.id} name={node.name} size={26} />
            <button className="org-card-select" aria-label={text.inspect(node.name)} aria-pressed={chosen.id === node.id} onClick={event => { event.stopPropagation(); inspect(node.id); }}><span className="org-name">{node.name}</span></button>
            {node.id !== BUILDER && !node.serves ? (
              <button
                className="icon-button small"
                title={text.startWith(node.name)}
                aria-label={text.startWith(node.name)}
                disabled={starting}
                onClick={(event) => {
                  event.stopPropagation();
                  onStart(node);
                }}
              >
                <Icon name="chat" size={14} />
              </button>
            ) : null}
          </div>
          {role ? (
            <div className="org-role" title={role}>
              {role}
            </div>
          ) : null}
          {activity.value ? <AgentActivity record={activity.value.nodes[node.id]} days={activity.value.days} /> : null}
          <div className="org-chips">
            {node.mount_all || node.mounts.length ? (
              <span className="org-chip" title={node.mount_all ? text.everySkillTitle : text.mountedSkillsTitle}>
                <Icon name="book" size={12} />
                {node.mount_all ? text.allSkills : copy.shared.skills(node.mounts.length)}
              </span>
            ) : null}
            {node.connectors.length ? (
              <span className="org-chip" title={text.dataFrom}>
                <Icon name="layers" size={12} />
                {copy.shared.connectors(node.connectors.length)}
              </span>
            ) : null}
            {(node.gate_reports || value.tree.nodes[node.id]?.gate_reports) ? (
              <span className="org-chip" data-gate-reports="true" title={wave3.organization.protectedSubtreeTitle}>
                <Icon name="lock" size={12} />
                {wave3.organization.protectedSubtreeChip}
              </span>
            ) : null}
          </div>
          {pluginOf(node.id) ? <div className="org-counts">{copy.shared.fromThePlugin(pluginOf(node.id)!.name)}</div> : null}
        </div>
        {reports.length ? <ul>{reports.map((other) => branch(other.id))}</ul> : null}
      </li>
    );
  };

  return (
    <div className="organization">
      <Card
        title={copy.shared.organization}
        actions={
          <div className="row wrap" style={{ gap: 6 }}>
            <button
              type="button"
              className="button secondary small"
              disabled={org.busy}
              data-install-quant-ic="true"
              onClick={() =>
                void request("POST", "/api/organization/quant-ic")
                  .then(() => {
                    org.reload();
                    roster.reload();
                  })
                  .catch(onError)
              }
            >
              {wave3.organization.installQuantIc}
            </button>
            <button className="button quiet small" onClick={() => setHistory(!history)}>
              {history ? copy.shared.hideHistory : copy.shared.history}
            </button>
          </div>
        }
      >
        {org.error ? <div className="stack"><ErrorNote error={org.error} /><div className="row wrap"><span className="faint">{copy.shared.lastOrganization}</span><button className="button secondary small" onClick={org.reload}>{copy.shared.retryOrganization}</button></div></div> : null}
        <details className="more organization-help"><summary>{text.howTo}</summary><p className="muted">{text.howToText}</p></details>
        <OrganizationFeedback org={org} />
        <div className="row between organization-pan">
          <span className="faint">{text.inStructure(value.nodes.filter((node) => node.in_structure && !node.serves).length, edges.left || edges.right)}</span>
          <div className="row" style={{ gap: 4 }}>
            {([-1, 1] as const).map((direction) => <button key={direction} data-direction={direction} className="icon-button small" aria-controls={chartId} aria-label={direction < 0 ? text.scrollOrganizationLeft : text.scrollOrganizationRight} title={direction < 0 ? text.scrollLeft : text.scrollRight} disabled={direction < 0 ? !edges.left : !edges.right} onClick={() => {
              const box = motion.current;
              box?.scrollBy({ left: direction * box.clientWidth * 0.75, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
            }}><Icon name="chevron" size={14} /></button>)}
          </div>
        </div>
        <div ref={motion} id={chartId} className="org-chart-scroll" role="region" aria-label={text.chart} tabIndex={edges.left || edges.right ? 0 : undefined} aria-busy={org.busy} onScroll={updateEdges}>
          <ul className="org-chart" aria-label={text.agentOrganization}>
            {branch(value.root)}
          </ul>
        </div>
        {value.version ? <UsageLine id="organization" version={value.version} kind="organization" compact /> : null}
        <section
          className={`org-out${outTarget ? " drop" : ""}`}
          aria-label={copy.shared.notInStructure}
          onDragOver={(event) => {
            if (!event.dataTransfer.types.includes(DRAG.agent)) return;
            event.preventDefault();
            setOutTarget(true);
          }}
          onDragLeave={() => setOutTarget(false)}
          onDrop={(event) => {
            event.preventDefault();
            setOutTarget(false);
            const agent = event.dataTransfer.getData(DRAG.agent);
            const found = byId.get(agent);
            if (!found || found.built_in) return onError(new Error(text.stayIn));
            void org.takeOut(agent);
          }}
        >
          <div className="org-out-head">
            <Icon name="layers" size={14} />
            <span className="inspector-label">{copy.shared.notInStructure}</span>
            <span className="faint">{text.outHint}</span>
          </div>
          {value.nodes.some((node) => !node.in_structure && !node.serves) ? (
            <ul className="org-chart org-out-list" aria-label={text.outside}>
              {value.nodes.filter((node) => !node.in_structure && !node.serves).map((node) => branch(node.id))}
            </ul>
          ) : (
            <div className="faint">{text.noneOut}</div>
          )}
        </section>
        {history ? (
          value.version ? (
            <div style={{ marginTop: 12 }}>
              <Versions id="organization" onChange={org.reload} onError={onError} />
            </div>
          ) : (
            <div className="faint" style={{ marginTop: 12 }}>{text.noChanges}</div>
          )
        ) : null}
      </Card>
      <div ref={side} className="organization-side" role="region" aria-label={text.inspector(chosen.name)} tabIndex={-1}>
        <button className="link-button organization-return" onClick={() => {
          const target = side.current?.parentElement?.querySelector<HTMLButtonElement>(`[data-motion-key="${CSS.escape(chosen.id)}"] .org-card-select`);
          target?.focus({ preventScroll: true });
          target?.scrollIntoView({ block: "center", inline: "nearest", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
        }}><Icon name="arrow" size={12} /> {text.back}</button>
        <AgentInspector node={chosen} card={roster.value?.agents.find((item) => item.id === chosen.id)} org={org} starting={starting} {...(pluginOf(chosen.id) ? { plugin: pluginOf(chosen.id)! } : {})} onStart={onStart} onSelect={inspect} onError={onError} />
        {requestedSkill !== undefined && !availableSkill ? <Card ref={libraryDetails} title={text.skillUnavailable}><p>{text.skillUnavailableText}</p><a className="link-button" {...pageLink({ page: "agents", params: { tab: "skills", ...(requestedSkill ? { skill: requestedSkill } : {}) } })}>{requestedSkill ? text.openSkillDetails : text.openSkills} <Icon name="open" size={12} /></a></Card> : null}
        {/* A service reads with its caller's access: nothing is mounted on it. */}
        {chosen.serves ? null : <Card title={text.library}>
          <p className="library-target">{text.forBefore}<strong>{chosen.name}</strong>{text.forAfter}</p>
          <Library
            scope="organization"
            skills={value.skills}
            connectors={value.connectors}
            plugins={plugins.value?.plugins ?? []}
            mounted={(kind, id) => kind !== "agent" && isMounted(kind, id)}
            selected={(kind, id) => opened?.kind === kind && opened.id === id}
            onSelect={(kind, id) => {
              if (kind === "agent") inspect(id);
              else {
                libraryOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
                setOpened((current) => current?.kind === kind && current.id === id ? undefined : { kind, id });
              }
            }}
          />
        </Card>}
        {opened && openedItem && !chosen.serves ? (
          <Card ref={libraryDetails} title={openedItem.name} actions={<button className="icon-button small" title={common.actions.close} aria-label={text.closeItem} onClick={closeLibraryItem}><Icon name="close" size={14} /></button>}>
            {opened.kind === "skill" ? <SkillView key={opened.id} id={opened.id} compact showTitle={false} /> : <div className="stack" style={{ gap: 8 }}>
              <p className="muted" style={{ margin: 0 }}>{value.connectors.find((item) => item.id === opened.id)?.provides}</p>
              {value.connectors.find((item) => item.id === opened.id)?.mcp ? <span className="faint">{text.pluginSource}</span> : value.connectors.find((item) => item.id === opened.id)?.needs === "network" ? <span className="faint">{text.needsNetwork}</span> : null}
            </div>}
            <div className="library-mount-action">
              <div className="faint">{isMounted(opened.kind, opened.id) ? text.mountedOn(chosen.name) : text.notMountedOn(chosen.name)}</div>
              <button className="button secondary small long" disabled={org.busy || chosen.id === BUILDER || (opened.kind === "connector" && !isMounted(opened.kind, opened.id) && !org.acceptsConnector(chosen.id, opened.id))} onClick={() => {
                if (opened.kind === "skill") void (isMounted(opened.kind, opened.id) ? org.unmount(chosen.id, opened.id) : org.mount(chosen.id, opened.id)).catch(onError);
                else void org.connect(chosen.id, opened.id, !isMounted(opened.kind, opened.id)).catch(onError);
              }}>{isMounted(opened.kind, opened.id) ? text.removeFrom(chosen.name) : copy.shared.mountOn(chosen.name)}</button>
              <p className="faint">{chosen.id === BUILDER ? text.builderNoSkills : opened.kind === "connector" && !org.acceptsConnector(chosen.id, opened.id) ? text.marketNeedsResearch : text.nextTurn}</p>
            </div>
          </Card>
        ) : null}
      </div>
    </div>
  );
}

/** The selected agent at a glance, with every change the organization makes to it, as labeled actions. */
function AgentInspector({ node, card, org, plugin, starting, onStart, onSelect, onError }: { node: Shown; card: AgentCard | undefined; org: OrganizationApi; plugin?: Plugin; starting: boolean; onStart(node: Shown): void; onSelect(id: string): void; onError(error: unknown): void }) {
  const openPlugin = useOpenPlugin();
  const arrival = useArrival<HTMLElement>(node.id);
  const talks = useLoad(get<{ conversations: ConversationSummary[] }>("/api/conversations"), []);
  const value = org.value!;
  const root = node.id === value.root;
  const reports = value.nodes.filter((other) => other.parent === node.id);
  const reachable = below(value.tree.nodes, node.id);
  const parents = value.nodes.filter((other) => other.id !== node.id && !reachable.has(other.id) && other.id !== BUILDER && other.in_structure);
  const recent = (talks.value?.conversations ?? []).filter((item) => (root ? item.agent === "copilot" : item.agent === node.id)).slice(0, 3);
  const act = (work: () => Promise<unknown>) => void work().catch(onError);
  const retire = async () => {
    if (!(await confirmDialog(copy.shared.retireConfirm(node.name)))) return;
    act(async () => {
      await request("POST", `/api/assets/${node.id}/retire`, { reason: english(copy).shared.retiredReason });
      onSelect(value.root);
      org.reload();
    });
  };
  return (
    <Card ref={arrival} title={node.name}>
      <div className="stack" style={{ gap: 10 }}>
        <div className="faint">
          {root ? text.defaultAssistant : node.serves ? text.helperTool : node.built_in ? copy.shared.builtIn : plugin ? text.fromPlugin(plugin.name) : ORIGINS[node.origin ?? "build"]}
          {!node.in_structure && !node.serves ? text.notDelegated : ""}
        </div>
        <div className="row wrap" style={{ gap: 8 }}>
          <a className="button small" {...pageLink({ page: "agent", params: { id: node.id } })}>
            {copy.shared.openWorkbench}
          </a>
          {node.id !== BUILDER && !node.serves ? (
            <button className="button secondary small" disabled={starting} onClick={() => onStart(node)}>
              {copy.shared.startConversation}
            </button>
          ) : null}
        </div>
        {roleOf(node, value.root, card) ? <div className="muted">{roleOf(node, value.root, card)}</div> : null}
        {!node.built_in ? (
          <RoleView node={node} org={org} />
        ) : node.role?.owns.length ? (
          <dl className="inspector-role">
            <dt>{copy.role.owns}</dt>
            <dd>{node.role.owns.join(copy.shared.semicolon)}</dd>
            <dt>{copy.shared.leavesToOthers}</dt>
            <dd>{node.role.notOwns.join(copy.shared.semicolon)}</dd>
          </dl>
        ) : null}
        <div className="inspector-facts">
          <span>{copy.shared.reportsTo}</span>
          {root || node.serves ? (
            <span className="faint">{text.noOne}</span>
          ) : (
            <select
              className="inspector-select"
              value={node.parent ?? ""}
              aria-label={text.whom(node.name)}
              onChange={(event) => act(async () => (event.target.value ? org.move(node.id, event.target.value) : org.takeOut(node.id)))}
            >
              {parents.map((other) => (
                <option key={other.id} value={other.id}>
                  {other.name}
                </option>
              ))}
              {node.built_in ? null : <option value="">{copy.shared.notInStructure}</option>}
            </select>
          )}
          <span>{copy.shared.agentsUnderIt}</span>
          {reports.length ? (
            <span className="inspector-list">
              {reports.map((other) => (
                <button key={other.id} className="link-button" onClick={() => onSelect(other.id)}>
                  {other.name}
                </button>
              ))}
            </span>
          ) : (
            <span className="faint">{copy.shared.none}</span>
          )}
          <span>{copy.shared.skillsTitle}</span>
          {node.mount_all ? (
            <span>{text.availableSkills(node.mounts.length)}</span>
          ) : node.mounts.length ? (
            <span className="inspector-list">
              {node.mounts.map((item) => (
                <a key={item.id} className="link-button" {...pageLink({ page: "agents", params: { tab: "skills", skill: item.id } })} title={copy.shared.openItem(item.name)}>
                  {item.name}
                </a>
              ))}
            </span>
          ) : (
            <span className="faint">{copy.shared.none}</span>
          )}
          <span>{copy.shared.pluginsTitle}</span>
          {root ? (
            <span className="faint">{text.everyPlugin}</span>
          ) : node.plugins?.length ? (
            <span className="inspector-list">
              {node.plugins.map((item) => (
                <button key={item.id} className="link-button" onClick={() => openPlugin(item.id)} title={copy.shared.openItem(item.name)}>
                  {item.name}
                </button>
              ))}
            </span>
          ) : (
            <span className="faint">{copy.shared.none}</span>
          )}
          <span>{copy.shared.connectorsTitle}</span>
          <span>{node.connectors.length ? <span className="inspector-list">{connectorList(node.connectors).map((name) => <span key={name}>{name}</span>)}</span> : <span className="faint">{copy.shared.none}</span>}</span>
          <span>{copy.shared.modelTitle}</span>
          <span>{root || node.id === BUILDER || !card?.model ? copy.shared.defaultModel : modelLabel(card.model)}</span>
          {!root && !node.serves && (node.hands_work || Boolean(node.gate_reports || value.tree.nodes[node.id]?.gate_reports)) ? (
            <>
              <span>{wave3.organization.subtreeGateLabel}</span>
              <label className="row" style={{ gap: 6, fontSize: "0.78125rem" }}>
                <input
                  type="checkbox"
                  disabled={org.busy}
                  checked={Boolean(node.gate_reports || value.tree.nodes[node.id]?.gate_reports)}
                  onChange={(event) => act(async () => org.setGateReports(node, event.target.checked))}
                />
                <span>{wave3.organization.protectSubtreeCheck}</span>
              </label>
            </>
          ) : null}
          {recent.length ? (
            <>
              <span>{copy.shared.conversations}</span>
              <span className="inspector-list">
                {recent.map((item) => (
                  <a key={item.id} className="link-button" {...pageLink({ page: "conversation", params: { id: item.id } })} title={item.title}>
                    {item.title}
                  </a>
                ))}
              </span>
            </>
          ) : null}
        </div>
        {node.hands_work || (!node.built_in && node.in_structure && value.nodes.some((other) => other.id === node.parent && other.hands_work)) ? <Details key={node.id} title={text.delegation}><Collaboration node={node} org={org} /></Details> : null}
        {node.built_in ? (
          <Details title={copy.shared.technicalDetails}>
            <div className="stack faint" style={{ gap: 4, fontSize: "0.75rem" }}>
              <span>ID: <code>{node.id}</code></span>
              {card?.capabilities?.length ? <span>{copy.shared.technicalCapabilities} <code>{card.capabilities.join(", ")}</code></span> : null}
              {card?.version ? <span>{copy.shared.technicalVersion} <code>{card.version}</code></span> : null}
            </div>
          </Details>
        ) : null}
        {!node.built_in ? (
          <div className="row wrap" style={{ gap: 8 }}>
            {node.in_structure ? (
              <button className="button quiet small" title={text.takeOutTitle} onClick={() => act(async () => org.takeOut(node.id))}>
                {copy.shared.takeOut}
              </button>
            ) : null}
            {plugin ? (
              <button className="button quiet small long" onClick={() => openPlugin(plugin.id)}>
                {text.managePlugin(plugin.name)}
              </button>
            ) : (
              <button className="button quiet small danger" onClick={retire}>
                {copy.shared.retire}
              </button>
            )}
          </div>
        ) : null}
      </div>
    </Card>
  );
}

type WorkActivity = { days: string[]; nodes: Record<string, { requests: number; units: number; daily: number[]; daily_units: number[]; outcomes: { done: number; partial: number; ended: number }; working: number; last: number | null }> };

/** Request participation includes direct conversations and delegated work. Unit delivery remains a separate count. */
function AgentActivity({ record, days }: { record: WorkActivity["nodes"][string] | undefined; days: string[] }) {
  const total = record?.requests;
  if (!record || !total) return <div className="org-idle">{copy.activity.idle}</div>;
  const daily = record.daily;
  const most = Math.max(1, ...daily);
  const { done, partial, ended } = record.outcomes;
  const counted = copy.activity.requests;
  return (
    <div className="org-activity">
      {record.working ? (
        <span className="state-mark live" title={copy.activity.inNowTitle(record.working)}>
          <span className="dot live" />
          {copy.activity.inNow(record.working)}
        </span>
      ) : null}
      <span className="org-days" title={copy.activity.tookPart(total)}>
        {daily.map((value, index) => (
          <span key={days[index] ?? index} className="org-day" style={{ opacity: value ? 0.25 + 0.75 * (value / most) : undefined }} data-on={value ? "" : undefined} title={copy.activity.day(days[index] ?? "", value)} />
        ))}
      </span>
      <span className="org-work-count">{counted(total)}</span>
      {record.units ? <span className="org-work-count">{copy.activity.workUnits(record.units)}</span> : null}
      <span className="org-outcomes">
        {done ? (
          <span className="state-mark good" title={copy.activity.done(done)}>
            <Icon name="check" size={12} />
            {done}
          </span>
        ) : null}
        {partial ? (
          <span className="state-mark warn" title={copy.activity.partial(partial)}>
            <Icon name="alert" size={12} />
            {partial}
          </span>
        ) : null}
        {ended ? (
          <span className="state-mark bad" title={copy.activity.ended(ended)}>
            <Icon name="close" size={12} />
            {ended}
          </span>
        ) : null}
      </span>
    </div>
  );
}

/** What a member owns in the organization and leaves to others: its dispatcher reads both to choose whom to hand work
 * to. The user edits it here; learning may propose a change for the user to adopt. */
function RoleView({ node, org }: { node: Shown; org: OrganizationApi }) {
  const [draft, setDraft] = useState<{ owns: string; notOwns: string }>();
  const lines = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean);
  const role = node.role ?? { owns: [], notOwns: [] };
  const save = async () => {
    const next = { owns: lines(draft!.owns), notOwns: lines(draft!.notOwns) };
    if (!next.owns.length || !next.notOwns.length) return;
    if (await org.setRole(node.id, next)) setDraft(undefined);
  };
  return (
    <div className="stack" style={{ gap: 6 }}>
      <div className="row" style={{ justifyContent: "space-between", gap: 8 }}>
        <span className="inspector-label">{copy.role.title}</span>
        {draft === undefined ? (
          <button className="button quiet small" onClick={() => setDraft({ owns: role.owns.join("\n"), notOwns: role.notOwns.join("\n") })}>
            {copy.role.edit}
          </button>
        ) : null}
      </div>
      {draft ? (
        <>
          <label className="faint" htmlFor={`owns-${node.id}`}>{copy.role.ownsLines}</label>
          <textarea id={`owns-${node.id}`} className="input" rows={3} value={draft.owns} onChange={(event) => setDraft({ ...draft, owns: event.target.value })} />
          <label className="faint" htmlFor={`leaves-${node.id}`}>{copy.role.leavesLines}</label>
          <textarea id={`leaves-${node.id}`} className="input" rows={3} value={draft.notOwns} onChange={(event) => setDraft({ ...draft, notOwns: event.target.value })} />
          <div className="row" style={{ gap: 8 }}>
            <button className="button small" disabled={!lines(draft.owns).length || !lines(draft.notOwns).length} onClick={() => void save()}>
              {common.actions.save}
            </button>
            <button className="button secondary small" onClick={() => setDraft(undefined)}>
              {common.actions.cancel}
            </button>
          </div>
        </>
      ) : role.owns.length ? (
        <dl className="inspector-role">
          <dt>{copy.role.owns}</dt>
          <dd>{role.owns.join(copy.shared.semicolon)}</dd>
          <dt>{copy.shared.leavesToOthers}</dt>
          <dd>{role.notOwns.join(copy.shared.semicolon)}</dd>
        </dl>
      ) : (
        <div className="faint">{copy.role.notSet}</div>
      )}
    </div>
  );
}
