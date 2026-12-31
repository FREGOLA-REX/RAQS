// Projects: research lines. A project keeps its conversations, reports, notes and measurement defaults together and
// links the shared data and documents it uses; agents and skills stay with the organization.

import { type CSSProperties, Fragment, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { call, get, keep, patchQuery, peek, request, upload } from "../api.ts";
import type { WorkState } from "../../../src/shared/work-view.ts";
import { type PageTarget, urlOf } from "../../../src/shared/pages.ts";
import { Faces, Segments, StateMark } from "../chat/Work.tsx";
import { TaskStatusBadge } from "../chat/TaskCard.tsx";
import type { TaskStatus } from "../../../src/shared/task.ts";
import { navigate, pageLink, taskLink } from "../router.ts";
import { Icon } from "../ui/icons.tsx";
import { Card, Empty, ErrorNote, Page, Spinner, useLoad, when } from "../ui/kit.tsx";
import { datasetName } from "../ui/sharedText.ts";
import { setViewState, useViewState } from "../ui/viewState.ts";
import { DraftConflict, TextEditor } from "../ui/TextEditor.tsx";
import { type Project, type ProjectSummary } from "../ui/projects.tsx";
import { SkeletonCards } from "../ui/Skeleton.tsx";
import { ProjectDocuments } from "./ProjectDocuments.tsx";
import { type Member, membersOf, ProjectContents, ProjectOverview, projectOutputs } from "./ProjectWorkbench.tsx";
import { ReadingCanvas, ReadsInCanvas } from "./ReadingCanvas.tsx";
import { NEW_CONVERSATION, objectOf, readTarget } from "./readingAddress.ts";
import { CANVAS_MIN, CONTENTS, foldersOf, setReadingLayout, useReadingLayout } from "./readingLayout.ts";
import { Seam } from "../ui/Seam.tsx";
import { common } from "../i18n/common.ts";
import { projects as copy } from "../i18n/projects.ts";

/** A write's complete response updates the existing readers, including an older list read still in flight. */
function keepProject(project: Project) {
  keep(get<Project>(`/api/projects/${project.id}`), project);
  // The list carries counts, not the conversations and notes themselves (§193.9 P6).
  const { conversations, notes, ...own } = project;
  const summary: ProjectSummary = { ...own, counts: { conversations: conversations.length, notes: notes.length } };
  for (const archived of [false, true]) patchQuery(get<{ projects: ProjectSummary[] }>(`/api/projects${archived ? "?archived=1" : ""}`), (value) => ({
    ...value, projects: project.state === (archived ? "archived" : "active")
      ? [summary, ...value.projects.filter((item) => item.id !== project.id)]
      : value.projects.filter((item) => item.id !== project.id),
  }));
}

export function Projects({ onConversations }: { onConversations(): void }) {
  const projects = useLoad(get<{ projects: ProjectSummary[] }>("/api/projects"), []);
  const archived = useLoad(get<{ projects: ProjectSummary[] }>("/api/projects?archived=1"), []);
  const [view, setView] = useViewState<{ creating: boolean; showArchived: boolean; restoring: Record<string, { busy: boolean; error?: unknown }> }>("projects-view", () => ({ creating: false, showArchived: false, restoring: {} }));
  const { creating, showArchived } = view;
  const setCreating = (creating: boolean) => setView((previous) => ({ ...previous, creating }));
  const restoring = useRef(new Set<string>());
  const restore = async (id: string) => {
    if (restoring.current.has(id) || view.restoring[id]?.busy) return;
    restoring.current.add(id);
    setView((previous) => ({ ...previous, restoring: { ...previous.restoring, [id]: { busy: true } } }));
    try {
      keepProject(await request<Project>("POST", `/api/projects/${id}/archive`, { archived: false }));
      projects.reload(); archived.reload(); onConversations();
      setView((previous) => ({ ...previous, restoring: { ...previous.restoring, [id]: { busy: false } } }));
    } catch (error) {
      setView((previous) => ({ ...previous, restoring: { ...previous.restoring, [id]: { busy: false, error } } }));
    } finally { restoring.current.delete(id); }
  };
  const active = projects.value?.projects ?? [];
  return (
    <Page
      title={common.pages.projects}
      actions={
        <button className="button" data-guide="new-project" onClick={() => setCreating(true)}>
          <Icon name="plus" size={16} />
          {copy.list.newProject}
        </button>
      }
    >
      <ErrorNote error={projects.error} />
      {projects.error ? <div className="row"><span className="faint">{projects.value ? copy.list.lastProjects : copy.list.unreadable}</span><button className="button secondary small" disabled={projects.loading} onClick={projects.reload}>{projects.loading ? common.actions.retrying : copy.list.retry}</button></div> : null}
      {creating ? <NewProject onCancel={() => setCreating(false)} onCreated={(id) => { setCreating(false); onConversations(); navigate({ page: "project", params: { id } }); }} /> : null}
      {projects.loading && !projects.value ? <SkeletonCards label={copy.list.reading} count={2} /> : null}
      {projects.value && !projects.error && active.length === 0 && !creating ? (
        <Card>
          <Empty title={copy.list.empty}>{copy.list.emptyNote}</Empty>
        </Card>
      ) : null}
      <div className="grid two">
        {active.map((project) => (
          <section key={project.id} className="card project-card" onClick={() => navigate({ page: "project", params: { id: project.id } })}>
            <div className="project-card-head">
              <span className="project-card-icon" aria-hidden="true"><Icon name="folder" size={19} /></span>
              <div className="project-card-copy">
                <h2 className="card-title" style={{ margin: 0 }}>
                  <a className="project-name resource-open" {...pageLink({ page: "project", params: { id: project.id } })}>{project.name}</a>
                </h2>
                {project.description ? <p className="muted ellipsis-2">{project.description}</p> : null}
              </div>
            </div>
            <div className="project-card-facts">
              <span>{common.count.conversations(project.counts.conversations)}</span>
              <span>{copy.count.reports(project.studies.length)}</span>
              <span>{copy.count.experiments(project.experiments)}</span>
              <span className="faint">{copy.updated(when(project.updated, true))}</span>
            </div>
          </section>
        ))}
      </div>
      <ErrorNote error={archived.error} />
      {archived.error ? <button className="button secondary small" disabled={archived.loading} onClick={archived.reload}>{archived.loading ? common.actions.retrying : copy.list.retryArchived}</button> : null}
      {archived.value?.projects.length ? (
        <>
          <button className="nav-item nav-archived" aria-expanded={showArchived} onClick={() => setView((previous) => ({ ...previous, showArchived: !showArchived }))} style={{ marginTop: 16 }}>
            <Icon name="archive" size={14} />
            {copy.list.archivedProjects(archived.value.projects.length)}
          </button>
          {showArchived ? (
            <Card>
              {archived.value.projects.map((project) => (
                <div key={project.id} className="restore-project">
                <div className="choice">
                  <a className="link-button" {...pageLink({ page: "project", params: { id: project.id } })}>
                    {project.name}
                  </a>
                  <button className="button secondary small" disabled={view.restoring[project.id]?.busy} aria-label={copy.list.restoreNamed(project.name)} onClick={() => void restore(project.id)}>
                    <Icon name="restore" size={14} />
                    {view.restoring[project.id]?.busy ? copy.list.restoring : common.actions.restore}
                  </button>
                </div>
                <ErrorNote error={view.restoring[project.id]?.error} /></div>
              ))}
            </Card>
          ) : null}
        </>
      ) : null}
    </Page>
  );
}

function NewProject({ onCancel, onCreated }: { onCancel(): void; onCreated(id: string): void }) {
  const [view, setView] = useViewState<{ name: string; description: string; busy: boolean; error?: unknown; created?: { id: string; name: string } }>("new-project", () => ({ name: "", description: "", busy: false }));
  const { name, description, error, busy } = view;
  const fields = useId();
  const inFlight = useRef(false), active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const create = async () => {
    if (busy || inFlight.current || !name.trim()) return;
    inFlight.current = true;
    setView((previous) => ({ ...previous, busy: true, error: undefined, created: undefined }));
    try {
      const project = await request<Project>("POST", "/api/projects", { name: name.trim(), description: description.trim() });
      keepProject(project);
      setView({ name: "", description: "", busy: false, created: { id: project.id, name: project.name } });
      if (active.current) onCreated(project.id);
    } catch (failure) {
      setView((previous) => ({ ...previous, busy: false, error: failure }));
    } finally { inFlight.current = false; }
  };
  return (
    <Card title={copy.create.title}>
      {view.created ? <div className="notice-bar" role="status">{copy.create.createdBefore}<button className="link-button" onClick={() => { onCancel(); navigate({ page: "project", params: { id: view.created!.id } }); }}>{view.created.name}</button>{copy.create.createdAfter}</div> : null}
      <form className="stack" aria-label={copy.create.title} aria-busy={busy} onSubmit={(event) => { event.preventDefault(); void create(); }}>
        <div className="field">
          <label htmlFor={`${fields}-name`}>{copy.create.name}</label>
          <input id={`${fields}-name`} className="input" autoFocus maxLength={120} disabled={busy} value={name} onChange={(event) => setView((previous) => ({ ...previous, name: event.target.value }))} placeholder={copy.create.namePlaceholder} />
        </div>
        <div className="field">
          <label htmlFor={`${fields}-description`}>{copy.create.about}</label>
          <input id={`${fields}-description`} className="input" maxLength={2000} disabled={busy} value={description} onChange={(event) => setView((previous) => ({ ...previous, description: event.target.value }))} placeholder={copy.create.aboutPlaceholder} />
        </div>
        <ErrorNote error={error} />
        <div className="row">
          <button className="button" type="submit" disabled={busy || !name.trim()}>
            {busy ? copy.create.creating : copy.create.create}
          </button>
          <button className="button secondary" type="button" disabled={busy} onClick={onCancel}>
            {common.actions.cancel}
          </button>
        </div>
      </form>
    </Card>
  );
}

type ProjectDraftView = { busy: boolean; saving: boolean; editing: boolean; archiving?: boolean; error?: unknown };


export function ProjectPage({ id, read, beside, folder, onConversations }: { id: string; read?: string; beside?: string; folder?: string; onConversations(): void }) {
  const project = useLoad(get<Project>(`/api/projects/${id}`), [id]);
  const value = project.value;
  // A member named by the address is read beside the contents (§131); the overview and the rest wait one click away.
  const reading = readTarget(read);
  const second = reading ? readTarget(beside) : undefined;
  const outputs = useLoad(projectOutputs(id), [id]);
  const [view, setView] = useViewState<ProjectDraftView>(`project:${id}`, () => ({ busy: false, saving: false, editing: false }));
  const { busy, error, editing } = view;
  const saving = view.saving || Boolean(view.archiving);
  const setBusy = (busy: boolean) => setView((previous) => ({ ...previous, busy }));
  const setError = (error: unknown) => setView((previous) => ({ ...previous, error }));
  const setEditing = (editing: boolean) => setView((previous) => ({ ...previous, editing }));
  const file = useRef<HTMLInputElement>(null);
  const archivePending = useRef(false);
  const save = async (change: Partial<Pick<Project, "name" | "description" | "dataset" | "defaults" | "preferences">>) => {
    if (!value || project.error) throw new Error(copy.page.unreadable);
    if (saving) throw new Error(copy.page.anotherSaving);
    setView((previous) => ({ ...previous, saving: true }));
    try {
      const current = peek(get<Project>(`/api/projects/${id}`)) ?? value;
      const spec = { name: current.name, description: current.description, dataset: current.dataset, defaults: current.defaults, preferences: current.preferences, ...change };
      project.set({ ...current, ...(await request<Project>("PUT", `/api/projects/${id}`, spec)) });
      onConversations();
    } finally { setView((previous) => ({ ...previous, saving: false })); }
  };
  const archive = async (archived: boolean) => {
    if (archivePending.current || view.archiving || busy || saving || project.error) return;
    archivePending.current = true;
    setView((previous) => ({ ...previous, archiving: true, error: undefined }));
    try {
      const changed = await request<Project>("POST", `/api/projects/${id}/archive`, { archived });
      keepProject(changed);
      project.set(changed);
      onConversations();
    } catch (failure) {
      setError(failure);
    } finally { archivePending.current = false; setView((previous) => ({ ...previous, archiving: false })); }
  };
  const attach = async (picked: File | undefined) => {
    if (!picked || busy || saving || project.error) return;
    setBusy(true);
    try {
      await upload(picked, false, id);
      project.reload();
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  const members = value ? membersOf(value, outputs.value?.outputs ?? []) : [];
  const titleOf = (target: PageTarget) => target.page === "conversation" && urlOf(target) === NEW_CONVERSATION ? copy.newConversation : members.find((member) => objectOf(member.target) === objectOf(target))?.title;
  const contents = (beside?: PageTarget) => value ? (
    <ProjectContents key={`contents:${id}`} project={value} {...(beside ? { reading: beside } : {})} onNewConversation={(folder) => navigate({ page: "project", params: { id, read: NEW_CONVERSATION, ...(folder ? { folder } : {}) } })} upload={<>
      <input ref={file} type="file" accept=".pdf,.docx,.pptx,.md,.txt" hidden onChange={(event) => { const picked = event.target.files?.[0]; event.target.value = ""; void attach(picked); }} />
      <button className="icon-button" title={busy ? copy.page.uploading : copy.page.addMaterialHint} aria-label={copy.page.addMaterial} onClick={() => file.current?.click()} disabled={busy || saving || Boolean(project.error)}>{busy ? <Spinner /> : <Icon name="upload" size={16} />}</button>
    </>} byType={<ProjectDocuments key={id} project={value} upload={null} />} />
  ) : null;

  // The reading layout (§131 addendum): the contents beside the canvas hide and widen for this viewer. Reading two side
  // by side puts them away (§135) until they are shown again for that pair.
  const layout = useReadingLayout();
  const grid = useRef<HTMLDivElement>(null);
  const contentsId = useId();
  const [contentsBeside, setContentsBeside] = useState(false);
  useEffect(() => { if (!second) setContentsBeside(false); }, [Boolean(second)]);
  const contentsHidden = second ? !contentsBeside : layout.contentsHidden;
  const showContents = (show: boolean) => (second ? setContentsBeside(show) : setReadingLayout(() => ({ contentsHidden: !show })));
  // A folder in the trail shows that folder in the contents, opened and in view.
  const [revealing, setRevealing] = useState<string>();
  useEffect(() => {
    if (!revealing || contentsHidden) return;
    setRevealing(undefined);
    showFolder(grid.current, revealing);
  }, [revealing, contentsHidden]);
  // Opened at a folder (a folder's name in the sidebar, A+): the overview's Contents shows that folder.
  useEffect(() => {
    if (!folder || reading || !value) return;
    setViewState(`project:${id}:contents`, "folders");
    let tries = 0;
    const attempt = () => { if (!showFolder(document.querySelector(".project-contents"), folder) && tries++ < 30) requestAnimationFrame(attempt); };
    requestAnimationFrame(attempt);
  }, [id, folder, Boolean(reading), Boolean(value)]);

  if (!value) {
    return (
      <Page title={common.pages.project}>
        <ErrorNote error={project.error} />
        {project.error ? <button className="button secondary small" onClick={project.reload}>{copy.page.retry}</button> : <Spinner />}
      </Page>
    );
  }
  return (
    <Page
      title={value.name}
      subtitle={value.description || undefined}
      actions={
        <>
          <button className="icon-button" title={copy.page.renameHint} disabled={saving || Boolean(project.error)} onClick={() => setEditing(!editing)}>
            <Icon name="pencil" size={16} />
          </button>
          {value.state === "archived" ? (
            <button className="button secondary" disabled={Boolean(view.archiving || busy || saving || project.error)} onClick={() => void archive(false)}>
              <Icon name="restore" size={16} />
              {view.archiving ? copy.page.restoring : common.actions.restore}
            </button>
          ) : (
            <button className="icon-button" title={view.archiving ? copy.page.archiving : copy.page.archiveHint} disabled={Boolean(view.archiving || busy || saving || project.error)} onClick={() => void archive(true)}>
              <Icon name="archive" size={16} />
            </button>
          )}
        </>
      }
    >
      {project.error ? <div className="stack"><ErrorNote error={project.error} /><div className="row"><span className="faint">{copy.page.lastProject}</span><button className="button secondary small" onClick={project.reload}>{copy.page.retry}</button></div></div> : null}
      {editing ? <Rename project={value} busy={saving} onSave={async (change) => (await save(change), setEditing(false))} onCancel={() => setEditing(false)} /> : null}
      {reading ? (<>
        <ReadingTrail project={value} reading={reading} members={members} complete={reading.page !== "artifact" || Boolean(outputs.value && outputs.value.total <= outputs.value.outputs.length)} contents={{ id: contentsId, hidden: contentsHidden, show: showContents }} folder={folder} onFolder={(path) => { showContents(true); setRevealing(path); }} />
        <div ref={grid} className="project-reading" style={{ "--contents": `${layout.contents}px` } as CSSProperties} data-contents-hidden={contentsHidden ? "" : undefined}>
          {contentsHidden ? null : <>
            <ReadsInCanvas project={id} id={contentsId} className="project-reading-contents">{contents(reading)}</ReadsInCanvas>
            <Seam
              label={copy.page.contentsWidth}
              controls={contentsId}
              value={layout.contents}
              direction={1}
              limits={() => ({ min: CONTENTS.min, max: Math.min(CONTENTS.max, (grid.current?.clientWidth ?? 0) - 16 - CANVAS_MIN) })}
              closeBelow={CONTENTS.closeBelow}
              apply={(width, closing) => { grid.current?.style.setProperty("--contents", `${width}px`); grid.current?.toggleAttribute("data-contents-closing", closing); }}
              commit={(width) => (width === null ? showContents(false) : setReadingLayout(() => ({ contents: width })))}
              reset={() => { grid.current?.style.setProperty("--contents", `${CONTENTS.initial}px`); setReadingLayout(() => ({ contents: CONTENTS.initial })); }}
            />
          </>}
          <ReadingCanvas key={id} project={id} reading={reading} {...(second ? { beside: second } : {})} titleOf={titleOf} />
        </div>
      </>) : (<>
        <ReadsInCanvas project={id}><ProjectOverview key={`overview:${id}`} project={value} /></ReadsInCanvas>
        <ErrorNote error={error} />
        <div className="project-layout">
          <div className="stack" style={{ gap: 16 }}>
            <ReadsInCanvas project={id}>
              {contents()}
              <ProjectWork project={id} />
            </ReadsInCanvas>
          </div>
          <aside className="project-context stack" aria-label={copy.page.context} style={{ gap: 16 }}>
            <Instructions project={value} busy={saving || Boolean(project.error)} onSave={(preferences) => save({ preferences })} />
            <Measurement project={value} busy={saving || Boolean(project.error)} onSave={(dataset, defaults) => save({ dataset, defaults })} />
          </aside>
        </div>
      </>)}
    </Page>
  );
}

/** One Task of a conversation in the project, or (plan null) the conversation's work units on no plan. */
type ProjectWorkRow = { conversation: string; plan: string | null; title: string; goal: string; state: WorkState | "idle"; task_status?: TaskStatus; steps: { id: string; title: string; status: string }[]; faces: { mode: string; agent?: { id: string; name: string } }[]; reports: number; updated: number };

/** Show one folder of the Contents: open it and the folders around it, bring it into view, focus it and mark it for a
 * moment. Whether it was found. */
function showFolder(root: ParentNode | null | undefined, path: string): boolean {
  const folder = root?.querySelector<HTMLDetailsElement>(`[data-folder="${CSS.escape(path)}"]`);
  if (!folder) return false;
  for (let at: HTMLDetailsElement | null = folder; at; at = at.parentElement?.closest<HTMLDetailsElement>("details.contents-folder") ?? null) at.open = true;
  const summary = folder.querySelector("summary");
  summary?.scrollIntoView({ block: "start", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
  summary?.focus({ preventScroll: true });
  folder.dataset.revealed = "";
  window.setTimeout(() => delete folder.dataset.revealed, 1600);
  return true;
}

/** Where the item read sits in the project (§131 addendum), in place of the project's header while reading: the project
 * (its overview), the user's folders holding the item, and the item. A folder is arrangement only, so the trail claims
 * no other relation; an item the contents do not hold says so rather than borrowing a place. */
function ReadingTrail({ project, reading, members, complete, contents, onFolder, folder: newIn }: {
  project: Project;
  reading: PageTarget;
  /** The folder a new conversation will be made in (§194.7). */
  folder?: string | undefined;
  members: readonly Member[];
  /** Whether `members` holds every member of the read item's kind, so a miss means it is outside the contents. */
  complete: boolean;
  contents: { id: string; hidden: boolean; show(show: boolean): void };
  onFolder(path: string): void;
}) {
  const blank = urlOf(reading) === NEW_CONVERSATION;
  const member = members.find((item) => objectOf(item.target) === objectOf(reading));
  const folder = blank ? newIn ?? "" : member ? project.placements.find((item) => item.kind === member.kind && item.ref === member.ref)?.folder ?? "" : undefined;
  const slash = <span className="reading-trail-slash" aria-hidden="true">/</span>;
  return (
    <div className="project-reading-bar">
      <button type="button" className="icon-button" aria-controls={contents.id} aria-expanded={!contents.hidden} title={contents.hidden ? copy.trail.showContents : copy.trail.hideContents} onClick={() => contents.show(contents.hidden)}>
        <Icon name="sidebar" size={16} />
      </button>
      <span className="sr-only">{project.name}</span>
      <nav className="reading-trail" aria-label={copy.trail.where}>
        <a {...pageLink({ page: "project", params: { id: project.id } })} title={copy.trail.overview}>{project.name}</a>
        {folder !== undefined ? foldersOf(folder).map((path) => <Fragment key={path}>{slash}<button type="button" title={copy.trail.showFolder} onClick={() => onFolder(path)}>{path.split("/").at(-1)}</button></Fragment>) : null}
        {blank ? <>{slash}<span className="reading-trail-current" aria-current="page">{copy.newConversation}</span></> : member ? <>{slash}<span className="reading-trail-current" aria-current="page">{member.title}</span></> : complete ? <>{slash}<span className="reading-trail-note">{copy.trail.outside}</span></> : null}
      </nav>
    </div>
  );
}

const GROUPS: { id: string; title: string; states: ProjectWorkRow["state"][]; icon: string }[] = [
  { id: "needs-you", title: common.states.needsYou, states: ["needs_you"], icon: "alert" },
  { id: "in-progress", title: copy.work.inProgress, states: ["running", "paused"], icon: "clock" },
  { id: "done", title: copy.work.doneEarlier, states: ["done", "partial", "ended", "idle"], icon: "check" },
];

/** A project's Tasks at a glance: each Task and conversation work, grouped by what needs you, in progress, and done. */
function ProjectWork({ project }: { project: string }) {
  const loaded = useLoad(get<{ work: ProjectWorkRow[] }>(`/api/projects/${project}/work`), [project]);
  const [expanded, setExpanded] = useViewState<Record<string, boolean>>(`project-work:${project}:expanded`, () => ({}));
  const rows = loaded.value?.work ?? [];
  const live = rows.some((row) => row.state === "running" || row.state === "needs_you");
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => { if (document.visibilityState === "visible") loaded.reload(); }, 8000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live]);
  return (
    <Card className="project-work" title={copy.work.title}>
      <ErrorNote error={loaded.error} />
      {loaded.error ? <div className="row wrap"><span className="faint">{loaded.value ? copy.work.lastTasks : copy.work.unreadable}</span><button className="button secondary small" disabled={loaded.loading} onClick={loaded.reload}>{loaded.loading ? common.actions.retrying : copy.work.retry}</button></div> : null}
      {loaded.loading && !loaded.value ? <div className="row faint" role="status"><Spinner />{copy.work.reading}</div> : null}
      {loaded.value && !loaded.error && rows.length === 0 ? <div className="faint">{copy.work.empty}</div> : null}
      {GROUPS.map((group) => {
        const shown = rows.filter((row) => group.states.includes(row.state));
        if (!shown.length) return null;
        return (
          <section key={group.id} className="project-work-group" aria-label={group.title}>
            <div className={`project-work-group-title ${group.states[0]}`}>
              <Icon name={group.icon} size={13} /> {group.title} <span className="faint">{shown.length}</span>
            </div>
            {(expanded[group.id] ? shown : shown.slice(0, 5)).map((row) => (
              <a
                key={`${row.conversation}:${row.plan ?? ""}`}
                className="project-work-row"
                {...(row.plan
                  ? taskLink({ kind: "task", conversation: row.conversation, task: row.plan })
                  : pageLink({ page: "conversation", params: { id: row.conversation } }))}
              >
                <span className="project-work-symbol" aria-hidden="true">
                {row.state === "idle" ? (
                  <span className="state-mark quiet" title={copy.work.noTask}>
                    <Icon name="chat" size={13} />
                  </span>
                ) : (
                  <StateMark state={row.state} bare />
                )}
                </span>
                <span className="project-work-row-copy">
                  <span className="project-work-row-goal">{row.goal}</span>
                  <span className="project-work-row-context">
                    {row.task_status ? <TaskStatusBadge status={row.task_status} compact /> : row.state !== "idle" ? <StateMark state={row.state} /> : <span>{common.pages.conversation}</span>}
                    {row.title && row.title !== row.goal ? <span>{row.title}</span> : null}
                  </span>
                </span>
                <span className="project-work-row-meta">{row.faces.length ? <Faces units={row.faces} owner={row.conversation} /> : null}
                {row.steps.length ? <Segments steps={row.steps} /> : null}
                {row.reports ? (
                  <span className="project-work-row-reports" title={copy.count.researchReports(row.reports)}>
                    <Icon name="file" size={13} />
                    {row.reports}
                  </span>
                ) : null}
                <span className="faint nowrap">{when(row.updated)}</span></span>
              </a>
            ))}
            {shown.length > 5 ? <button className="button quiet small project-work-more" aria-expanded={Boolean(expanded[group.id])} onClick={() => setExpanded((previous) => ({ ...previous, [group.id]: !previous[group.id] }))}>{expanded[group.id] ? copy.work.showFewer(group.title.toLowerCase()) : copy.work.showAll(shown.length, group.title.toLowerCase())}</button> : null}
          </section>
        );
      })}
    </Card>
  );
}

type RenameDraft = { name: string; description: string; base: { name: string; description: string } };
type RenameView = { draft?: RenameDraft; saving: boolean; error?: unknown };

function Rename({ project, onSave, onCancel, busy }: { project: Project; onSave(change: { name: string; description: string }): Promise<void>; onCancel(): void; busy: boolean }) {
  const [view, setView] = useViewState<RenameView>(`project:${project.id}:rename`, () => ({ saving: false }));
  const draft = view.draft ?? { name: project.name, description: project.description, base: { name: project.name, description: project.description } };
  const conflict = draft.base.name !== project.name || draft.base.description !== project.description;
  const cancel = () => { setView({ saving: false }); onCancel(); };
  const save = async () => {
    if (busy || view.saving || conflict || !draft.name.trim()) return;
    const submitted = draft;
    setView((previous) => ({ ...previous, draft: submitted, saving: true, error: undefined }));
    try {
      await onSave({ name: submitted.name.trim(), description: submitted.description.trim() });
      setView((previous) => previous.draft === submitted ? { saving: false } : { ...previous, saving: false });
    } catch (error) { setView((previous) => ({ ...previous, saving: false, error })); }
  };
  return <Card>
    <fieldset className="stack" aria-label={copy.rename.label} disabled={busy || view.saving} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
      {conflict && !view.saving ? <DraftConflict current={<>{project.name}<br />{project.description}</>} disabled={busy} onUseCurrent={cancel} onKeep={() => setView((previous) => ({ ...previous, error: undefined, draft: { ...draft, base: { name: project.name, description: project.description } } }))} /> : null}
      <div className="field"><label htmlFor="project-name">{copy.rename.name}</label><input id="project-name" className="input" value={draft.name} maxLength={120} onChange={(event) => setView((previous) => ({ ...previous, error: undefined, draft: { ...draft, name: event.target.value } }))} /></div>
      <div className="field"><label htmlFor="project-description">{copy.rename.about}</label><input id="project-description" className="input" value={draft.description} maxLength={2000} onChange={(event) => setView((previous) => ({ ...previous, error: undefined, draft: { ...draft, description: event.target.value } }))} /></div>
      <ErrorNote error={view.error} />
      <div className="row"><button className="button" aria-label={copy.rename.save} disabled={busy || view.saving || conflict || !draft.name.trim()} onClick={() => void save()}>{view.saving ? common.actions.saving : common.actions.save}</button><button className="button secondary" aria-label={copy.rename.cancel} disabled={busy || view.saving} onClick={cancel}>{common.actions.cancel}</button></div>
    </fieldset>
  </Card>;
}

/** How this line's work should be done and reported; every conversation in the project reads it. */
function Instructions({ project, onSave, busy }: { project: Project; onSave(preferences: string): Promise<void>; busy: boolean }) {
  return <Card><TextEditor scope={`project:${project.id}:instructions`} heading label={copy.instructions.label} value={project.preferences} limit={4000} busy={busy}
    empty={copy.instructions.empty}
    placeholder={copy.instructions.placeholder}
    onSave={async (text) => { await onSave(text); return true; }} /></Card>;
}

// The measurement fields a project can set, as a reader names them; the rest of a study's setup comes from its draft.
const words = copy.measurement;
/** Basis points: the same abbreviation in both languages. */
const BPS = "bps";
const COSTS: { key: string; label: string; unit: string }[] = [
  { key: "fee_bps", label: words.commission, unit: BPS },
  { key: "slippage_bps", label: words.slippage, unit: BPS },
  { key: "sell_tax_bps", label: words.sellTax, unit: BPS },
  { key: "min_fee", label: words.minCommission, unit: words.perTrade },
];
const LIMITS: { value: string; label: string; set: Record<string, unknown> }[] = [
  { value: "", label: words.studyDecides, set: {} },
  { value: "a_share", label: words.aShare, set: { price_limits: "a_share" } },
  { value: "flat", label: words.flat, set: { price_limits: "flat", limit_threshold: 0.095 } },
  { value: "none", label: words.noLimits, set: { price_limits: "flat", limit_threshold: null } },
];
const limitsOf = (defaults: Record<string, unknown>) =>
  defaults.price_limits === "a_share" ? "a_share" : "limit_threshold" in defaults && defaults.limit_threshold === null ? "none" : defaults.price_limits === "flat" ? "flat" : "";

/** The data and measurement every study in this project starts from, unless the conversation says otherwise. */
type MeasurementDraft = { dataset: string; defaults: Record<string, unknown>; base: string };
type MeasurementView = { draft?: MeasurementDraft; saving: boolean; error?: unknown };
const measurementSnapshot = (project: Project) => JSON.stringify([project.dataset, project.defaults], (_key, value) => value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]])) : value);

function Measurement({ project, onSave, busy }: { project: Project; onSave(dataset: string | null, defaults: Record<string, unknown>): Promise<void>; busy: boolean }) {
  const overview = useLoad(call<any>("workspace.overview"), []);
  const [view, setView] = useViewState<MeasurementView>(`project:${project.id}:measurement`, () => ({ saving: false }));
  const { draft, saving, error } = view;
  const setDraft = (draft?: MeasurementDraft) => setView((previous) => ({ ...previous, draft, error: undefined }));
  const conflict = draft !== undefined && draft.base !== measurementSnapshot(project);
  const listed: any[] = overview.value?.datasets ?? [];
  // A project's data may be a snapshot the overview no longer lists (an earlier one of a refreshed family): read it.
  const missing = project.dataset && overview.value && !listed.some((item) => item.id === project.dataset) ? project.dataset : undefined;
  const described = useLoad(missing ? call<any>("data.describe", { dataset: missing }) : async () => undefined, [missing]);
  const datasets: any[] = described.value ? [...listed, { ...described.value, instruments: described.value.instruments?.length ?? described.value.instruments }] : listed;
  const nameOf = (identity: string | null) => {
    const found = datasets.find((item) => item.id === identity);
    return found ? words.dataset(datasetName(found.source, found.end), found.instruments, found.start, found.end) : overview.loading || described.loading ? words.readingData : words.snapshotUnavailable;
  };
  const dataLine = (identity: string) => {
    const found = datasets.find((item) => item.id === identity);
    if (!found) return <a className="link-button" title={words.openSnapshot} {...pageLink({ page: "dataset", params: { id: identity } })}>{overview.loading || described.loading ? words.readingData : words.dataUnavailable}</a>;
    return (
      <a className="link-button stack" style={{ gap: 0, alignItems: "flex-start" }} {...pageLink({ page: "dataset", params: { id: identity } })}>
        <span>{datasetName(found.source, found.end)}</span>
        <span className="faint">
          {words.stocksSpan(found.instruments, found.start, found.end)}
        </span>
      </a>
    );
  };
  const readFeedback = <>
    <ErrorNote error={overview.error} />
    {overview.error ? <button className="button secondary small" disabled={overview.loading} onClick={overview.reload}>{overview.loading ? common.actions.retrying : words.retryCatalog}</button> : null}
    <ErrorNote error={described.error} />
    {described.error ? <button className="button secondary small" disabled={described.loading} onClick={described.reload}>{described.loading ? common.actions.retrying : words.retrySnapshot}</button> : null}
  </>;
  const defaults = project.defaults;
  const shown: [string, ReactNode][] = [
    ...(project.dataset ? [[words.data, dataLine(project.dataset)] as [string, ReactNode]] : []),
    ...COSTS.filter((item) => defaults[item.key] !== undefined).map((item): [string, ReactNode] => [item.label, words.costValue(String(defaults[item.key]), item.unit)]),
    ...(limitsOf(defaults) ? [[words.priceLimits, LIMITS.find((item) => item.value === limitsOf(defaults))!.label] as [string, ReactNode]] : []),
    ...(defaults.accept_start || defaults.accept_end ? [[words.holdoutWindow, `${String(defaults.accept_start ?? "…")} — ${String(defaults.accept_end ?? "…")}`] as [string, ReactNode]] : []),
    ...(defaults.benchmark ? [[words.benchmark, String(defaults.benchmark)] as [string, ReactNode]] : []),
  ];
  if (!draft) {
    return (
      <Card
        title={words.title}
        actions={
          <button className="icon-button" title={words.setHint} disabled={busy} onClick={() => setDraft({ dataset: project.dataset ?? "", defaults: { ...defaults }, base: measurementSnapshot(project) })}>
            <Icon name="pencil" size={16} />
          </button>
        }
      >
        {readFeedback}
        {shown.length ? (
          <div className="stack" style={{ gap: 6 }}>
            {shown.map(([label, text]) => (
              <div key={label} className="row" style={{ justifyContent: "space-between", gap: 12 }}>
                <span className="faint">{label}</span>
                <span style={{ textAlign: "right" }}>{text}</span>
              </div>
            ))}
            <div className="faint" style={{ marginTop: 6 }}>{words.defaultsNote}</div>
          </div>
        ) : (
          <div className="faint">{words.emptyNote}</div>
        )}
      </Card>
    );
  }
  const set = (key: string, value: unknown) => {
    const next = { ...draft.defaults };
    if (value === undefined || value === "") delete next[key];
    else next[key] = value;
    setDraft({ ...draft, defaults: next });
  };
  const setLimits = (choice: string) => {
    const next = { ...draft.defaults };
    delete next.price_limits;
    delete next.limit_threshold;
    setDraft({ ...draft, defaults: { ...next, ...LIMITS.find((item) => item.value === choice)!.set } });
  };
  const save = async () => {
    if (busy || saving || conflict) return;
    const submitted = draft;
    setView((previous) => ({ ...previous, saving: true, error: undefined }));
    try {
      await onSave(submitted.dataset || null, submitted.defaults);
      setView((previous) => previous.draft === submitted ? { saving: false } : { ...previous, saving: false });
    } catch (failure) { setView((previous) => ({ ...previous, saving: false, error: failure })); }
  };
  return (
    <Card title={words.title}>
      {readFeedback}
      <fieldset className="stack" aria-label={words.fieldset} disabled={busy || saving} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
        <div className="faint">{words.newOnly}</div>
        {conflict && !saving ? <DraftConflict disabled={busy} current={<><div className="faint">{words.dataPrefix}{project.dataset ? nameOf(project.dataset) : words.eachStudy}</div><div className="faint">{Object.entries(project.defaults ?? {}).filter(([, v]) => v !== null && v !== undefined && v !== "").map(([k, v]) => `${k.replace(/_/g, " ")}: ${String(v)}`).join(" · ") || words.defaultCosts}</div></>} onUseCurrent={() => setDraft(undefined)} onKeep={() => setDraft({ ...draft, base: measurementSnapshot(project) })} /> : null}
        <div className="field">
          <label>{words.data}</label>
          <select className="input" aria-label={words.dataSnapshot} value={draft.dataset} onChange={(event) => setDraft({ ...draft, dataset: event.target.value })}>
            <option value="">{words.eachStudy}</option>
            {draft.dataset && !datasets.some((item) => item.id === draft.dataset) ? <option value={draft.dataset}>{nameOf(draft.dataset)}</option> : null}
            {datasets.map((item) => (
              <option key={item.id} value={item.id}>
                {nameOf(item.id)}
              </option>
            ))}
          </select>
        </div>
        {COSTS.map((item) => (
          <div key={item.key} className="field">
            <label>
              {words.costField(item.label, item.unit)}
            </label>
            <input className="input" type="number" min={0} step="any" aria-label={words.costField(item.label, item.unit)} value={draft.defaults[item.key] === undefined ? "" : String(draft.defaults[item.key])} placeholder={words.studyDecides} onChange={(event) => set(item.key, event.target.value === "" ? undefined : Number(event.target.value))} />
          </div>
        ))}
        <div className="field">
          <label>{words.priceLimits}</label>
          <select className="input" aria-label={words.priceLimitsField} value={limitsOf(draft.defaults)} onChange={(event) => setLimits(event.target.value)}>
            {LIMITS.map((item) => (
              <option key={item.value} value={item.value}>
                {item.label}
              </option>
            ))}
          </select>
        </div>
        <div className="row" style={{ gap: 8 }}>
          <div className="field" style={{ flex: 1 }}>
            <label>{words.holdoutFrom}</label>
            <input className="input" aria-label={words.holdoutFromField} type="date" value={String(draft.defaults.accept_start ?? "")} onChange={(event) => set("accept_start", event.target.value || undefined)} />
          </div>
          <div className="field" style={{ flex: 1 }}>
            <label>{words.holdoutTo}</label>
            <input className="input" aria-label={words.holdoutToField} type="date" value={String(draft.defaults.accept_end ?? "")} onChange={(event) => set("accept_end", event.target.value || undefined)} />
          </div>
        </div>
        <div className="field">
          <label>{words.benchmarkCode}</label>
          <input className="input" aria-label={words.benchmarkField} value={String(draft.defaults.benchmark ?? "")} placeholder={words.none} onChange={(event) => set("benchmark", event.target.value.trim() || undefined)} />
        </div>
        <ErrorNote error={error} />
        <div className="row">
          <button className="button small" aria-label={words.save} disabled={busy || saving || conflict} onClick={() => void save()}>
            {saving ? common.actions.saving : common.actions.save}
          </button>
          <button className="button secondary small" aria-label={words.cancel} disabled={busy || saving} onClick={() => setDraft(undefined)}>
            {common.actions.cancel}
          </button>
        </div>
      </fieldset>
    </Card>
  );
}
