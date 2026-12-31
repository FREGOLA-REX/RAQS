// The library to mount from, the same on the organization and on an agent's page: skills, connectors and agents,
// searchable, each once under its own kind; one a plugin brought says which plugin. A plugin itself is a package, not
// something to mount: installing it already placed its agents and skills (Agents › Plugins manages it). Each item drags
// onto a place that takes it; a click selects it.

import { type ReactNode } from "react";
import { Icon } from "../ui/icons.tsx";
import { SearchField } from "../ui/kit.tsx";
import { useViewState } from "../ui/viewState.ts";
import { type Connector, DRAG, type Shown, type Skill } from "./Organization.tsx";
import { learning } from "../i18n/learning.ts";
import { localizeAgentName } from "../ui/builtinAgents.ts";

const copy = learning.library;

export type Plugin = { id: string; name: string; description: string; skills: string[]; agents: string[] };
export type LibraryKind = "skill" | "connector" | "agent";

export function Library({
  scope,
  skills,
  connectors,
  agents,
  plugins,
  mounted,
  selected,
  onSelect,
}: {
  scope: string;
  skills: readonly Skill[];
  connectors: readonly Connector[];
  /** Agents to offer; none on the organization, where the tree itself shows them. */
  agents?: readonly Shown[];
  plugins: readonly Plugin[];
  /** Whether the place being edited already has it; nothing is marked when no place is. */
  mounted(kind: LibraryKind, id: string): boolean;
  selected?(kind: LibraryKind, id: string): boolean;
  onSelect(kind: LibraryKind, id: string): void;
}) {
  const [query, setQuery] = useViewState(`library-search:${scope}`, () => "");
  const matches = (text: string) => !query.trim() || text.toLowerCase().includes(query.trim().toLowerCase());
  const broughtBy = (id: string) => plugins.find((plugin) => plugin.skills.includes(id) || plugin.agents.includes(id))?.name;
  return (
    <div className="library">
      <SearchField className="library-search" label={agents ? copy.searchAll : copy.searchSkills} placeholder={copy.searchPlaceholder} value={query} onChange={setQuery} />
      <LibrarySection title={copy.skills} icon="spark" searching={!!query.trim()}>
        {skills.filter((skill) => matches(`${skill.name} ${skill.scope}`)).map((skill) => (
          <LibraryItem key={skill.id} type={DRAG.skill} id={skill.id} label={skill.name} source={broughtBy(skill.id)} hint={copy.mountSkill(skill.scope)} mounted={mounted("skill", skill.id)} selected={selected?.("skill", skill.id)} onSelect={() => onSelect("skill", skill.id)} />
        ))}
      </LibrarySection>
      <LibrarySection title={copy.connectors} icon="database" searching={!!query.trim()}>
        {connectors.filter((connector) => matches(`${connector.name} ${connector.provides}`)).map((connector) => (
          <LibraryItem key={connector.id} type={DRAG.connector} id={connector.id} label={connector.name} hint={copy.useSource(`${connector.provides}${connector.mcp ? copy.pluginSource : connector.needs === "network" ? copy.needsNetwork : ""}`)} mounted={mounted("connector", connector.id)} selected={selected?.("connector", connector.id)} onSelect={() => onSelect("connector", connector.id)} />
        ))}
      </LibrarySection>
      {agents ? (
        <LibrarySection title={copy.agents} icon="team" searching={!!query.trim()}>
          {agents
            .map((agent) => ({ agent, label: localizeAgentName(agent.id, agent.name) }))
            .filter(({ agent, label }) => matches(`${label} ${agent.name}`))
            .map(({ agent, label }) => (
              <LibraryItem key={agent.id} type={DRAG.agent} id={agent.id} label={label} source={broughtBy(agent.id)} hint={copy.moveAgent} mounted={mounted("agent", agent.id)} selected={selected?.("agent", agent.id)} onSelect={() => onSelect("agent", agent.id)} />
            ))}
        </LibrarySection>
      ) : null}
    </div>
  );
}

function LibrarySection({ title, icon, children, searching }: { title: string; icon: string; children: ReactNode; searching: boolean }) {
  const items = Array.isArray(children) ? children.filter(Boolean) : children ? [children] : [];
  return (
    <div className="library-section">
      <div className="library-title" role="heading" aria-level={3} aria-label={searching ? copy.sectionMatches(title, items.length) : copy.sectionAvailable(title, items.length)}>
        <Icon name={icon} size={13} />
        {title}
        <span className="faint">{items.length}</span>
      </div>
      {items.length ? children : <div className="faint library-empty">{searching ? copy.noMatches : copy.noneAvailable}</div>}
    </div>
  );
}

function LibraryItem({ type, id, label, source, hint, mounted, selected, onSelect }: { type: string; id: string; label: string; source?: string; hint?: string; mounted: boolean; selected?: boolean; onSelect(): void }) {
  return (
    <button className="library-item" draggable aria-pressed={selected ?? false} onDragStart={(event) => event.dataTransfer.setData(type, id)} onClick={(event) => { event.currentTarget.focus({ preventScroll: true }); onSelect(); }} title={[mounted ? copy.mountedHere : "", hint ?? label].filter(Boolean).join("\n")} aria-label={mounted ? copy.mounted(label) : label}>
      <Icon name="grip" size={12} />
      <span className="library-text">
        <span>{label}</span>
        {source ? <span className="library-source">{copy.fromPlugin(source)}</span> : null}
      </span>
      {mounted ? <Icon name="check" size={12} /> : null}
    </button>
  );
}
