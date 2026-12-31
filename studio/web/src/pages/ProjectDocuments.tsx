// A project's members by type (the By type view of platform design §131): conversations, materials, reports, Artifacts,
// files and strategies, each with its canonical identity and reader. The Folders view shows the same members.
import { type ReactNode, useEffect, useState } from "react";
import { get } from "../api.ts";
import { pageLink } from "../router.ts";
import { ErrorNote, SearchField, Spinner, useLoad, when } from "../ui/kit.tsx";
import { Icon } from "../ui/icons.tsx";
import { savedStrategyTarget } from "../ui/reportLocale.ts";
import { type OutputItem, OutputLine } from "../ui/outputs.tsx";
import { noteName, type Project } from "../ui/projects.tsx";
import { useViewState } from "../ui/viewState.ts";
import { NEEDS } from "../ui/states.ts";
import { common } from "../i18n/common.ts";
import { projects } from "../i18n/projects.ts";
import "./project-documents.css";

const copy = projects.documents;

type Kind = "all" | "conversations" | "materials" | "reports" | "artifacts" | "files" | "strategies";
type Filters = { query: string; kind: Kind; origin: string; kept: boolean };
type Listed = { outputs: OutputItem[]; total: number; next_offset: number | null };
const initial: Filters = { query: "", kind: "all", origin: "all", kept: false };
const PAGE = 20;
const STUDY_STATE: Record<string, string> = projects.studyStates;

/** Canonical server search and pagination; cached rows stay within the exact query. */
function ArtifactResults({ project, query, conversation, kept }: { project: string; query: string; conversation?: string; kept: boolean }) {
  const [reading, setReading] = useState(query);
  useEffect(() => {
    const timer = setTimeout(() => setReading(query), 300);
    return () => clearTimeout(timer);
  }, [query]);
  const key = JSON.stringify([project, reading.trim(), conversation ?? null, kept]);
  const [offsets, setOffsets] = useViewState<number[]>(`project-documents:pages:${key}`, () => [0]);
  const offset = offsets.at(-1)!;
  const params = new URLSearchParams({ project, limit: String(PAGE), offset: String(offset), ...(kept ? { kept: "true" } : {}), ...(reading.trim() ? { query: reading.trim() } : {}), ...(conversation ? { conversation } : {}) });
  const loaded = useLoad(get<Listed>(`/api/outputs?${params}`), [key, offset]);
  const ready = query === reading;
  const page = ready ? loaded.value : undefined;
  const error = ready ? loaded.error : undefined;
  const busy = !ready || loaded.loading;
  const next = page?.next_offset ?? null;
  return <section className="project-document-group" aria-label={copy.artifactsGroup}>
    <div className="project-document-group-head"><h3>{copy.artifacts}</h3>{page ? <span className="faint">{reading.trim() ? projects.count.matchingArtifacts(page.total) : projects.count.artifacts(page.total)}</span> : null}</div>
    <p className="faint">{copy.artifactsNote}</p>
    <ErrorNote error={error} />
    {error ? <div className="row wrap"><span className="faint">{page ? copy.lastPage : copy.unreadable}</span><button className="button secondary small" disabled={busy} onClick={loaded.reload}>{copy.retry}</button></div> : null}
    {busy ? <div className="row faint" role="status"><Spinner />{page ? copy.updating : copy.reading}</div> : null}
    {page && !error && !busy && !page.outputs.length ? <p className="faint">{offset > 0 ? copy.pageEmpty : query.trim() || conversation ? copy.noMatch : copy.noneYet}</p> : null}
    {page?.outputs.length ? <table className="table"><tbody>{page.outputs.map(item => <OutputLine key={item.id} item={item} />)}</tbody></table> : null}
    {page || offsets.length > 1 ? <div className="project-document-pagination">
      <span className="faint" role="status">{page?.outputs.length ? projects.range(offset + 1, offset + page.outputs.length, page.total) : ""}</span>
      {offsets.length > 1 || next !== null ? <div className="row"><button className="button secondary small" disabled={busy || offsets.length === 1} onClick={() => setOffsets(previous => previous.at(-1) === offset ? previous.slice(0, -1) : previous)}>{copy.previous}</button><button className="button secondary small" disabled={busy || Boolean(error) || next === null} onClick={() => { if (next !== null && next > offset) setOffsets(previous => previous.at(-1) === offset ? [...previous, next] : previous); }}>{copy.next}</button></div> : null}
    </div> : null}
  </section>;
}

export function ProjectDocuments({ project, upload }: { project: Project; upload: ReactNode }) {
  const STANDING: Record<string, string> = { waiting: NEEDS.decision, adopted: copy.inUse, declined: copy.declined, replaced: copy.replaced };
  const [filters, setFilters] = useViewState<Filters>(`project:${project.id}:documents`, () => initial);
  const { query, kind, origin, kept } = filters;
  const search = query.trim().toLocaleLowerCase();
  const matches = (text: string) => !search || text.toLocaleLowerCase().includes(search);
  const [showAgentDrafts, setShowAgentDrafts] = useViewState(`project:${project.id}:show-agent-drafts`, () => false);
  const sources = project.sources.filter(source => matches(`${source.title} ${source.id}`));
  const allNotes = project.notes.filter(note => matches(`${noteName(note.path, project.folder)} ${note.path}`));
  const agentDraftCount = allNotes.filter(note => note.by === "agent").length;
  const files = showAgentDrafts ? allNotes : allNotes.filter(note => note.by !== "agent");
  const conversations = project.conversations.filter(item => item.project === project.id).sort((left, right) => right.updated - left.updated || left.id.localeCompare(right.id));
  const conversation = origin.startsWith("conversation:") ? origin.slice("conversation:".length) : undefined;
  const showMaterials = (kind === "all" || kind === "materials") && (origin === "all" || origin === "library");
  const showFiles = (kind === "all" || kind === "files") && (origin === "all" || origin === "folder");
  const showArtifacts = (kind === "all" || kind === "artifacts") && (origin === "all" || Boolean(conversation));
  const showConversations = (kind === "all" || kind === "conversations") && origin === "all";
  const showReports = (kind === "all" || kind === "reports") && origin === "all";
  const showStrategies = (kind === "all" || kind === "strategies") && origin === "all";
  const shownConversations = conversations.filter(item => matches(item.title || ""));
  const reports = project.studies.filter(study => matches(`${study.title ?? ""} ${study.objective}`));
  const strategies = (project.strategies ?? []).filter(item => matches(item.name));
  const filtered = Boolean(query) || kind !== "all" || origin !== "all" || kept;
  return <div className="project-documents">
    {upload ? <div className="project-documents-head">{upload}</div> : null}
    <div className="project-documents-controls">
      <SearchField className="project-documents-search" label={copy.search} placeholder={copy.searchPlaceholder} value={query} onChange={(text) => setFilters(previous => ({ ...previous, query: text }))} />
      <label className="field"><span>{copy.type}</span><select className="input" value={kind} onChange={event => setFilters(previous => ({ ...previous, kind: event.target.value as Kind }))}><option value="all">{copy.allTypes}</option><option value="conversations">{copy.conversations}</option><option value="materials">{copy.materials}</option><option value="reports">{copy.reports}</option><option value="artifacts">{copy.artifacts}</option><option value="files">{copy.notes}</option><option value="strategies">{copy.strategies}</option></select></label>
      <label className="field"><span>{copy.origin}</span><select className="input" value={origin} onChange={event => setFilters(previous => ({ ...previous, origin: event.target.value }))}><option value="all">{copy.allOrigins}</option><option value="library">{copy.library}</option><option value="folder">{copy.projectFolder}</option>{conversation && !conversations.some(item => item.id === conversation) ? <option value={origin}>{copy.previouslySelected}</option> : null}{conversations.map(item => <option key={item.id} value={`conversation:${item.id}`}>{item.title || projects.untitledConversation}{item.archived ? copy.archivedSuffix : ""}</option>)}</select></label>
    </div>
    <div className="project-documents-options">
      {showArtifacts ? <label className="check-label"><input type="checkbox" checked={kept} onChange={event => setFilters(previous => ({ ...previous, kept: event.target.checked }))} /> {copy.showKept}</label> : null}
      {filtered ? <button className="button quiet small" onClick={() => setFilters(initial)}>{copy.clearFilters}</button> : null}
    </div>
    <div className="project-document-groups">
      {showConversations ? <section className="project-document-group" aria-label={copy.conversationsGroup}>
        <div className="project-document-group-head"><h3>{copy.conversations}</h3><span className="faint">{common.count.conversations(shownConversations.length)}{search ? copy.matchingOf(conversations.length) : ""}</span></div>
        {shownConversations.length ? <ul className="project-document-list">{shownConversations.map(item => <li key={item.id}><a className="project-document-link" {...pageLink({ page: "conversation", params: { id: item.id } })}><Icon name="chat" size={16} /><span><span className="list-title">{item.title || projects.untitledConversation}</span><span className="faint">{item.archived ? copy.archivedPrefix : ""}{projects.updated(when(item.updated))}</span></span><Icon name="chevron" size={13} /></a></li>)}</ul> : <p className="faint">{search ? copy.noConversationsMatch : copy.noConversations}</p>}
      </section> : null}
      {showMaterials ? <section className="project-document-group" aria-label={copy.materialsGroup}>
        <div className="project-document-group-head"><h3>{copy.materials}</h3><span className="faint">{projects.count.materials(sources.length)}{search ? copy.matchingOf(project.sources.length) : ""}</span></div>
        {sources.length ? <ul className="project-document-list">{sources.map(source => <li key={source.id}><a className="project-document-link" {...pageLink({ page: "resource", params: { id: source.id } })}><Icon name="file" size={16} /><span><span className="list-title">{source.title}</span><span className="faint">{copy.uploadedMaterial}</span></span><Icon name="chevron" size={13} /></a></li>)}</ul> : <p className="faint">{search ? copy.noMaterialsMatch : copy.noMaterials}</p>}
      </section> : null}
      {showReports ? <section className="project-document-group" aria-label={copy.reportsGroup}>
        <div className="project-document-group-head"><h3>{copy.reports}</h3><span className="faint">{projects.count.reports(reports.length)} · {projects.count.experiments(project.experiments)}</span></div>
        {reports.length ? <ul className="project-document-list">{reports.map(study => <li key={study.study_id}><a className="project-document-link" {...pageLink({ page: "study", params: { id: study.study_id } })}><Icon name="chart" size={16} /><span><span className="list-title">{study.title || study.objective || copy.researchReport}</span><span className="faint">{STUDY_STATE[study.state] ?? study.state.replace(/_/g, " ")} · {projects.count.experiments(study.experiments)}</span></span><Icon name="chevron" size={13} /></a></li>)}</ul> : <p className="faint">{search ? copy.noReportsMatch : copy.noReports}</p>}
      </section> : null}
      {showArtifacts ? <ArtifactResults project={project.id} query={query} conversation={conversation} kept={kept} /> : null}
      {showFiles ? <section className="project-document-group" aria-label={copy.notesGroup}>
        <div className="project-document-group-head">
          <h3>{copy.notes}</h3>
          <span className="row" style={{ gap: 10 }}>
            <span className="faint">{projects.count.notes(files.length)}{search ? copy.matching : ""}</span>
            {agentDraftCount > 0 ? (
              <label className="check-label" style={{ fontSize: "0.75rem" }}>
                <input type="checkbox" checked={showAgentDrafts} onChange={(e) => setShowAgentDrafts(e.target.checked)} /> {copy.showDrafts(agentDraftCount)}
              </label>
            ) : null}
          </span>
        </div>
        {files.length ? <ul className="project-document-list">{files.map(note => <li key={note.path}><a className="project-document-link" {...pageLink({ page: "note", params: { path: note.path } })}><Icon name="file" size={16} /><span><span className="list-title">{noteName(note.path, project.folder)}</span><span className="faint">{note.by === "agent" ? copy.agentDraft : copy.yourNote} · {when(note.modified)}</span></span><Icon name="chevron" size={13} /></a></li>)}</ul> : <p className="faint">{search ? copy.noNotesMatch : copy.noNotes}</p>}
      </section> : null}
      {showStrategies ? <section className="project-document-group" aria-label={copy.strategiesGroup}>
        <div className="project-document-group-head"><h3>{copy.strategies}</h3><span className="faint">{projects.count.strategies(strategies.length)}</span></div>
        {strategies.length ? <ul className="project-document-list">{strategies.map(item => {
          const dest = savedStrategyTarget(project.id, { proposal_id: item.proposal_id, strategy: item.strategy, state: item.state });
          return <li key={item.proposal_id}><a className="project-document-link" {...pageLink(dest.target)}><Icon name="layers" size={16} /><span><span className="list-title">{item.name}</span><span className="faint">{STANDING[item.state] ?? item.state}</span></span><Icon name="chevron" size={13} /></a></li>;
        })}</ul> : <p className="faint">{search ? copy.noStrategiesMatch : copy.noStrategies}</p>}
      </section> : null}
      {!showMaterials && !showFiles && !showArtifacts && !showConversations && !showReports && !showStrategies ? <p className="faint" role="status">{copy.noType}</p> : null}
    </div>
  </div>;
}
