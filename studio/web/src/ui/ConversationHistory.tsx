// A bounded sidebar opens the same loaded conversations here; search never creates a second history store. Titles match
// here; what was said is searched by the host (§171) once two characters are typed, and opens at the user's words (§141).
import { type MouseEvent, useEffect, useRef, useState } from "react";
import { type ConversationSummary, fetchQuery, get } from "../api.ts";
import { pageLink } from "../router.ts";
import { ErrorNote, Segmented, Spinner, useLoad, when } from "./kit.tsx";
import { marked, plain, saidAt, searchable, searchNote, turnSearchPath, turnTarget, type TurnSearchResult } from "./historySearch.ts";
import { Icon } from "./icons.tsx";
import type { ProjectSummary } from "./projects.tsx";
import { common } from "../i18n/common.ts";
import { localeTag } from "../i18n/locale.ts";
import { ui } from "../i18n/ui.ts";
import { localizeAgentName } from "./builtinAgents.ts";

const copy = ui.history;

export function ConversationHistory({ conversations, archived, projects, archivedProjects = [], initial, current, onArchiveChange, onRestoreProject, onClose }: {
  conversations: ConversationSummary[];
  archived: ConversationSummary[];
  projects: { id: string; name: string }[];
  /** Archived projects, listed on the Archived tab with a way back; their conversations stay with them. */
  archivedProjects?: ProjectSummary[];
  onRestoreProject?(project: ProjectSummary): Promise<void>;
  initial: { project?: string; archived?: boolean };
  current?: string;
  onArchiveChange(id: string, archived: boolean): Promise<void>;
  onClose(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [project, setProject] = useState(initial.project ?? "");
  const [tab, setTab] = useState(initial.archived ? "archived" : "active");
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<unknown>();
  useEffect(() => { dialog.current?.showModal(); search.current?.focus(); }, []);
  // What was said is read after a pause in typing, for the open tab and project.
  const [typed, setTyped] = useState("");
  useEffect(() => { const timer = setTimeout(() => setTyped(query), 300); return () => clearTimeout(timer); }, [query]);
  const path = searchable(typed) ? turnSearchPath(typed, { archived: tab === "archived", project }) : undefined;
  const said = useLoad<TurnSearchResult | undefined>(async () => (path ? fetchQuery(get<TurnSearchResult>(path)) : undefined), [path]);
  const close = (event: MouseEvent<HTMLAnchorElement>, link: ReturnType<typeof pageLink>) => { link.onClick(event); if (event.defaultPrevented) dialog.current?.close(); };
  const names = new Map(projects.map((item) => [item.id, item.name]));
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const source = tab === "archived" ? archived : conversations;
  const matches = source.filter((item) => {
    const text = [item.title, item.agentName ?? item.agent, item.project ? names.get(item.project) ?? "" : ""].join(" ").toLocaleLowerCase();
    return (!project || (project === "none" ? !item.project : item.project === project)) && terms.every((term) => text.includes(term));
  });
  const projectMatches = tab === "archived" && !project ? archivedProjects.filter((item) => terms.every((term) => item.name.toLocaleLowerCase().includes(term))) : [];
  const restoreProject = async (item: ProjectSummary) => {
    if (!onRestoreProject) return;
    setBusy(item.id);
    setError(undefined);
    try { await onRestoreProject(item); }
    catch (failure) { setError(failure); }
    finally { setBusy(undefined); }
  };
  const archive = async (conversation: ConversationSummary) => {
    setBusy(conversation.id);
    setError(undefined);
    try { await onArchiveChange(conversation.id, !conversation.archived); }
    catch (failure) { setError(failure); }
    finally { setBusy(undefined); }
  };
  return <dialog ref={dialog} className="reader-dialog history-dialog" aria-labelledby="history-title" onClose={onClose}>
    <div className="row between">
      <h2 className="card-title" id="history-title">{copy.title}</h2>
      <button className="button quiet small" onClick={() => dialog.current?.close()}>{common.actions.close}</button>
    </div>
    <div className="history-search">
      <input ref={search} type="search" className="input" aria-label={copy.searchLabel} placeholder={copy.searchPlaceholder} value={query} onChange={(event) => setQuery(event.target.value)} />
      <select className="inspector-select" aria-label={copy.filterLabel} value={project} onChange={(event) => setProject(event.target.value)}>
        <option value="">{copy.allProjects}</option>
        <option value="none">{copy.noProject}</option>
        {projects.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select>
    </div>
    <div className="row between wrap">
      <Segmented label={copy.statusLabel} value={tab} onChange={setTab} options={[{ value: "active", label: copy.active(conversations.length) }, { value: "archived", label: copy.archived(archived.length) }]} />
      <span className="faint" role="status">{common.count.conversations(matches.length)}</span>
    </div>
    <ErrorNote error={error} />
    <div className="history-results">
      {projectMatches.length ? <section className="history-projects" aria-label={copy.archivedProjects}>
        <h3 className="history-group">{common.pages.projects}</h3>
        {projectMatches.map((item) => <div key={item.id} className="history-result">
          <a className="history-open" {...pageLink({ page: "project", params: { id: item.id } })} onClick={(event) => close(event, pageLink({ page: "project", params: { id: item.id } }))}>
            <span className="history-title"><Icon name="folder" size={14} /> {item.name}</span>
            <span className="faint">{[copy.keptWithIt(item.counts.conversations), copy.changed(when(item.updated, true))].join(" · ")}</span>
          </a>
          <button className="button secondary small" disabled={busy !== undefined} title={copy.restoreProjectHint} onClick={() => void restoreProject(item)}>
            <Icon name="restore" size={14} /> {common.actions.restore}
          </button>
        </div>)}
        {matches.length ? <h3 className="history-group">{copy.conversations}</h3> : null}
      </section> : null}
      {matches.map((item) => <div key={item.id} className={`history-result${item.id === current ? " active" : ""}`}>
        <a className="history-open" {...pageLink({ page: "conversation", params: { id: item.id } })} onClick={event => {
          pageLink({ page: "conversation", params: { id: item.id } }).onClick(event);
          if (event.defaultPrevented) dialog.current?.close();
        }}>
          <span className="history-title">{item.title}</span>
          <span className="faint">{[item.project ? names.get(item.project) ?? copy.archivedProject : undefined, item.agentName ? localizeAgentName(item.agent, item.agentName) : undefined, new Date(item.updated).toLocaleDateString(localeTag, { year: "numeric", month: "short", day: "numeric" }), item.id === current ? copy.openNow : undefined].filter(Boolean).join(" · ")}</span>
        </a>
        <button className="icon-button" disabled={busy !== undefined} title={item.archived ? copy.restoreConversation : copy.archiveConversation} aria-label={item.archived ? copy.restoreItem(item.title) : copy.archiveItem(item.title)} onClick={() => void archive(item)}>
          <Icon name={item.archived ? "restore" : "archive"} size={16} />
        </button>
      </div>)}
      {!matches.length && !projectMatches.length ? <p className="muted history-empty">{path ? copy.noTitles : query || project ? copy.noMatches : tab === "archived" ? copy.noArchived : copy.none}</p> : null}
      {path ? <section className="history-said" aria-label={copy.saidLabel} aria-busy={said.loading}>
        <div className="history-said-head"><h3>{copy.said}</h3>{said.loading ? <span className="faint" role="status"><Spinner /> {copy.searching}</span> : said.value ? <span className="faint" role="status">{copy.matches(said.value.turns.length)}</span> : null}</div>
        {said.value && searchNote(said.value) ? <p className="faint history-said-note">{searchNote(said.value)}</p> : null}
        {said.error ? <div className="row"><ErrorNote error={said.error} /><button className="button secondary small" disabled={said.loading} onClick={said.reload}>{copy.retrySearch}</button></div> : null}
        {(said.value?.turns ?? []).map((turn) => {
          const link = pageLink(turnTarget(turn));
          return <a key={`${turn.conversation}:${turn.entry}`} className="history-turn" {...link} onClick={(event) => close(event, link)}>
            <span className="history-title">{turn.title}</span>
            <span className="history-turn-said">{marked(plain(turn.said), typed).map((part, index) => (part.mark ? <mark key={index}>{part.text}</mark> : part.text))}</span>
            {turn.matched.in === "answer" ? <span className="history-turn-answer"><span className="faint">{copy.inAnswer}</span>{marked(plain(turn.matched.text), typed).map((part, index) => (part.mark ? <mark key={index}>{part.text}</mark> : part.text))}</span> : null}
            <span className="faint">{[turn.project ? names.get(turn.project) ?? copy.archivedProject : undefined, saidAt(turn.at) ? when(turn.at) : undefined].filter(Boolean).join(" · ")}</span>
          </a>;
        })}
        {said.value && !said.value.turns.length && !said.loading ? <p className="muted history-empty">{copy.nothingSaid}</p> : null}
      </section> : null}
    </div>
  </dialog>;
}
