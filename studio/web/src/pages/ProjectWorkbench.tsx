// A research project as a workbench (platform design §131): an overview of where the research stands, read from its
// records, and the project's contents in the user's folders or by type. Folders only arrange: no object is moved,
// renamed or copied, and each opens in its own reader.
import { type ReactNode, useId, useState } from "react";
import { type ConversationSummary, get } from "../api.ts";
import { navigate, pageLink } from "../router.ts";
import { Card, ErrorNote, Segmented, useLoad, when } from "../ui/kit.tsx";
import { Icon } from "../ui/icons.tsx";
import { savedStrategyTarget } from "../ui/reportLocale.ts";
import { KEPT, type OutputItem, outputTarget } from "../ui/outputs.tsx";
import { noteName, type PlacedKind, type Placement, type Project, type ProjectSummary } from "../ui/projects.tsx";
import { useViewState } from "../ui/viewState.ts";
import { MARK, NEEDS } from "../ui/states.ts";
import { type PageTarget, urlOf } from "../../../src/shared/pages.ts";
import { NeedsYouRows } from "../ui/NeedsYou.tsx";
import { SkeletonCards } from "../ui/Skeleton.tsx";
import type { OverviewResearch, ProjectOverview } from "../../../src/shared/project-overview.ts";
import { objectOf } from "./readingAddress.ts";
import { announce, failed } from "../ui/changes.ts";
import { type ConversationActions, ConversationMenu, TitleEditor } from "../ui/ConversationMenu.tsx";
import { FolderMenu, type FolderActions, MemberMenu } from "../ui/MemberMenu.tsx";
import { DropTarget, draggable, dropText, useDragged } from "../ui/memberDrag.ts";
import { openRowMenu } from "../ui/ProjectMenu.tsx";
import { archiveConversation, createFolder, createNote, deleteFolder, renameFolder } from "./projectOps.ts";
import { common } from "../i18n/common.ts";
import { projects as copy } from "../i18n/projects.ts";
import "./project-workbench.css";

type Overview = ProjectOverview<{ id: string; name: string; next?: number | null }>;

/** Where a project's automatic research is followed: its strategy's improvement view, or the conversation a question
 * was asked in (§43.9). */
const researchHome = (item: OverviewResearch): PageTarget | undefined => {
  if (item.kind !== "question") return { page: "strategy", params: { id: item.strategy, view: "improvement" } };
  const asked = item.origin ?? item.conversation;
  return asked ? { page: "conversation", params: { id: asked } } : undefined;
};
const words = copy.overview;
const RESEARCH: Record<OverviewResearch["state"], string> = words.research;

const WINDOW: Record<string, string> = words.windows;

/** Where the research stands, every line linked to the record it comes from; conclusions are listed, never merged. */
export function ProjectOverview({ project }: { project: Project }) {
  const loaded = useLoad(get<Overview>(`/api/projects/${project.id}/overview`), [project.id, project.updated]);
  const value = loaded.value;
  const heading = useId();
  return (
    <section className="project-overview" aria-labelledby={heading}>
      <div className="project-overview-head"><h2 id={heading}>{words.title}</h2>{loaded.loading && value ? <span className="faint" role="status">{words.updating}</span> : null}</div>
      <ErrorNote error={loaded.error} />
      {loaded.error ? <div className="row"><span className="faint">{value ? words.lastOverview : words.unreadable}</span><button className="button secondary small" disabled={loaded.loading} onClick={loaded.reload}>{words.retry}</button></div> : null}
      {!value && !loaded.error ? <SkeletonCards label={words.reading} count={2} /> : null}
      {value ? <div className="project-overview-grid">
        <div className="project-overview-block project-overview-goal">
          <h3>{words.goal}</h3>
          {value.goal ? <p>{value.goal}</p> : <p className="faint">{words.noGoal}</p>}
        </div>
        <div className="project-overview-block project-overview-findings">
          <h3>{words.findings}{value.findings.length > 1 ? <span className="faint">{words.findingsNote}</span> : null}</h3>
          {value.findings.length ? <ul>{value.findings.map((finding) => <li key={finding.study}>
            <a className="link-button" {...pageLink({ page: "study", params: { id: finding.study } })}>{finding.title}</a>
            <p>{finding.verdict ?? (finding.readable ? words.noConclusion : words.reportUnreadable)}</p>
            <div className="project-overview-conditions">
              {finding.version ? <span>{words.version(finding.version.position, finding.version.of)}</span> : null}
              {Object.entries(finding.windows ?? {}).filter(([name]) => WINDOW[name]).map(([name, [start, end]]) => <span key={name}>{words.window(WINDOW[name]!, start, end)}</span>)}
              <span className={finding.simulated ? "warn" : undefined}>{finding.simulated ? words.simulated : words.market}</span>
              <span>{finding.holdout === "evaluated" ? words.holdoutEvaluated : words.holdoutNotEvaluated}</span>
              <span>{when(finding.created)}</span>
            </div>
          </li>)}</ul> : <p className="faint">{words.noFindings}</p>}
        </div>
        <div className="project-overview-block">
          <h3>{MARK.needs_you.label}</h3>
          <NeedsYouRows list={value.waiting} limit={4} empty={words.nothingWaits} viewKey={`project:${project.id}`} />
        </div>
        <div className="project-overview-block">
          <h3>{words.inProgress}</h3>
          {value.running.length || value.research.length || value.schedules.length ? <ul>
            {value.running.map((item) => <li key={item.conversation + item.goal}><a className="link-button" {...pageLink({ page: "conversation", params: { id: item.conversation } })}>{item.goal}</a> <span className="faint">· {item.state === "paused" ? words.paused : words.working}</span></li>)}
            {value.research.map((item) => { const home = researchHome(item); return <li key={item.strategy}>{home ? <a className="link-button" {...pageLink(home)}>{item.name}</a> : item.name} <span className="faint">{words.automaticResearch}{RESEARCH[item.state]}{item.next && item.state === "on" ? words.nextRound(item.next) : ""}</span></li>; })}
            {value.schedules.map((item) => <li key={item.id}><a className="link-button" {...pageLink({ page: "schedules", params: {} })}>{item.name}</a> <span className="faint">{words.scheduled}</span></li>)}
          </ul> : <p className="faint">{words.nothingRunning}</p>}
        </div>
        <div className="project-overview-block">
          {/* What its research reports themselves recommend doing next, each linked to its report (maintainer asked what this meant). */}
          <h3>{words.nextSteps}<span className="faint">{words.nextStepsNote}</span></h3>
          {value.next_steps.length ? <ul>{value.next_steps.slice(0, 5).map((item, index) => <li key={index}>{item.text} <a className="link-button faint" {...pageLink({ page: "study", params: { id: item.study } })}>{words.fromReport(item.title)}</a></li>)}</ul> : <p className="faint">{words.noNextSteps}</p>}
        </div>
      </div> : null}
    </section>
  );
}

export type Member = {
  kind: PlacedKind;
  ref: string;
  title: string;
  detail: string;
  target: PageTarget;
  updated: number;
  /** An Artifact's conversation, which it goes with (§194.3). */
  conversation?: { id: string; title?: string };
  /** Who wrote a file. */
  by?: "agent" | "user";
};
const KIND: Record<PlacedKind, { label: string; plural: string; icon: string }> = {
  conversation: { ...copy.kinds.conversation, icon: "chat" },
  resource: { ...copy.kinds.resource, icon: "book" },
  study: { ...copy.kinds.study, icon: "chart" },
  output: { ...copy.kinds.output, icon: "flask" },
  file: { ...copy.kinds.file, icon: "file" },
  strategy: { ...copy.kinds.strategy, icon: "layers" },
};
const ORDER: PlacedKind[] = ["conversation", "resource", "study", "output", "file", "strategy"];
const ROOT = "";
/** The newest outputs a folder view reads, with every placed one however old; By type pages through all of them. */
const OUTPUTS_READ = 100;

/** The project's Artifacts as its contents and its reading canvas read them, one shared query. */
export const projectOutputs = (project: string) => get<{ outputs: OutputItem[]; total: number }>(`/api/outputs?project=${encodeURIComponent(project)}&kept=true&placed=true&limit=${OUTPUTS_READ}`);

/** The project's members as the folder view lists them, each with its own home.
 *  Agent working drafts stay inside their Task's Working files bundle unless explicitly placed into a folder. */
export function membersOf(project: Project, outputs: readonly OutputItem[]): Member[] {
  const strategies = new Map((project.strategies ?? []).map((item) => [item.strategy, item]));
  const placedFiles = new Set(project.placements.filter((p) => p.kind === "file" && p.folder).map((p) => p.ref));
  const keptNotes = project.notes.filter((item) => item.by !== "agent" || placedFiles.has(item.path));
  return [
    ...project.conversations.map((item): Member => ({ kind: "conversation", ref: item.id, title: item.title || copy.untitledConversation, detail: item.archived ? copy.archived : copy.updated(when(item.updated, true)), target: { page: "conversation", params: { id: item.id } }, updated: item.updated })),
    ...project.sources.map((item): Member => ({ kind: "resource", ref: item.id, title: item.title, detail: copy.members.uploadedSource, target: { page: "resource", params: { id: item.id } }, updated: 0 })),
    ...project.studies.map((item): Member => ({ kind: "study", ref: item.study_id, title: item.title || item.objective, detail: `${copy.studyStates[item.state] ?? item.state.replace(/_/g, " ")} · ${copy.count.experiments(item.experiments)}`, target: { page: "study", params: { id: item.study_id } }, updated: item.created })),
    ...outputs.map((item): Member => ({ kind: "output", ref: item.id, title: item.title, detail: [item.state === "current" ? null : KEPT[item.state][0], item.from?.title ? copy.members.from(item.from.title) : null].filter(Boolean).join(" · ") || copy.updated(when(item.updated, true)), target: outputTarget(item), updated: item.updated, ...(item.from ? { conversation: { id: item.from.conversation, ...(item.from.title ? { title: item.from.title } : {}) } } : {}) })),
    ...keptNotes.map((item): Member => ({ kind: "file", ref: item.path, title: noteName(item.path, project.folder), detail: `${item.by === "agent" ? copy.members.agentNote : copy.members.yourNote} · ${when(item.modified)}`, target: { page: "note", params: { path: item.path } }, updated: item.modified, by: item.by })),
    ...[...strategies.values()].map((item): Member => {
      const dest = savedStrategyTarget(project.id, { proposal_id: item.proposal_id, strategy: item.strategy, state: item.state });
      return { kind: "strategy", ref: item.strategy, title: item.name, detail: ({ waiting: NEEDS.decision, adopted: copy.members.inUse, declined: copy.members.declined, replaced: copy.members.replaced } as Record<string, string>)[item.state] ?? item.state, target: dest.target, updated: 0 };
    }),
  ];
}

type Editing =
  | { kind: "create"; parent: string }
  | { kind: "rename"; path: string }
  | { kind: "note"; folder: string }
  | { kind: "title"; conversation: string }
  | undefined;

/** An icon that means "a new one": the kind's icon with a small plus, as VS Code's Explorer draws New Folder. */
const NewIcon = ({ name }: { name: string }) => <span className="new-icon" aria-hidden="true"><Icon name={name} size={16} /><Icon name="plus" size={9} /></span>;

/** The project's contents: the user's folders, or every member by type. Both views show the same objects. Beside the
 * reading canvas (`reading`) it is the list to read from, the member read marked. Every row and folder has its menu
 * (⋯ or a right click), the same as in the sidebar; dragging shows where a row will land; every change can be undone
 * (§194). */
export function ProjectContents({ project, byType, upload, reading, onNewConversation }: { project: Project; byType: ReactNode; upload: ReactNode; reading?: PageTarget; onNewConversation(folder: string | null): void }) {
  const [chosen, setView] = useViewState<"folders" | "type">(`project:${project.id}:contents`, () => "folders");
  const view = reading ? "folders" : chosen;
  const outputs = useLoad(projectOutputs(project.id), [project.id]);
  const projects = useLoad(get<{ projects: ProjectSummary[] }>("/api/projects"), []);
  const [editing, setEditing] = useState<Editing>();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const dragging = useDragged();
  const members = membersOf(project, outputs.value?.outputs ?? []);
  const placed = new Map(project.placements.map((item: Placement) => [`${item.kind}:${item.ref}`, item.folder]));
  const folderOf = (member: Member) => placed.get(`${member.kind}:${member.ref}`) ?? ROOT;
  const arrangement = { folders: project.folders, placements: project.placements };
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    try {
      await work();
      return true;
    } catch (failure) {
      setError(failure);
      return false;
    } finally {
      setBusy(false);
    }
  };
  const begin = (next: Editing, text = "") => { setEditing(next); setName(text); };
  const end = () => { setEditing(undefined); setName(""); };
  const submit = async () => {
    const text = name.trim();
    if (!editing || !text) return;
    const done = editing.kind === "create" ? await run(() => createFolder(project.id, editing.parent ? `${editing.parent}/${text}` : text))
      : editing.kind === "rename" ? await run(() => renameFolder(project.id, editing.path, editing.path.includes("/") ? `${editing.path.slice(0, editing.path.lastIndexOf("/"))}/${text}` : text))
      : editing.kind === "note" ? await run(async () => {
        const path = await createNote(project, text, editing.folder || null);
        navigate({ page: "project", params: { id: project.id, read: urlOf({ page: "note", params: { path } }) } });
      })
      : false;
    if (done) end();
  };
  const folderActions: FolderActions = {
    onNewConversation: (folder) => onNewConversation(folder),
    onNewNote: (folder) => begin({ kind: "note", folder }),
    onNewFolder: (parent) => begin({ kind: "create", parent }),
    onRename: (path) => begin({ kind: "rename", path }, path.split("/").at(-1)!),
    onDelete: (path) => void run(() => deleteFolder(project.id, path, arrangement)),
  };
  const conversationActions = (conversation: ConversationSummary): ConversationActions => ({
    onRename: () => begin({ kind: "title", conversation: conversation.id }),
    onArchive: (item) => archiveConversation(item, !item.archived).catch((failure) => failed(copy.contents.archiveFailed, failure)),
    onChanged: (message) => { if (message) announce(message); },
    onDeleted: (gone) => {
      announce(copy.ops.deleted(gone.title));
      if (reading?.page === "conversation" && reading.params.id === gone.id) navigate({ page: "project", params: { id: project.id } });
    },
    onError: (message) => announce(message),
  });
  const row = (member: Member) => {
    const current = reading !== undefined && objectOf(member.target) === objectOf(reading);
    const folder = folderOf(member) || null;
    const conversation = member.kind === "conversation" ? project.conversations.find((item) => item.id === member.ref) : undefined;
    const item = { kind: member.kind, ref: member.ref, title: member.title };
    return (
    <li key={`${member.kind}:${member.ref}`} className="contents-item" data-member={`${member.kind}:${member.ref}`} data-current={current || undefined} data-dragging={dragging?.kind === member.kind && dragging.ref === member.ref ? true : undefined} onContextMenu={openRowMenu} {...(busy ? {} : draggable({ ...item, project: project.id, folder }))}>
      <Icon name={KIND[member.kind].icon} size={16} />
      {conversation && editing?.kind === "title" && editing.conversation === conversation.id
        ? <TitleEditor conversation={conversation} onDone={end} />
        : <a className="contents-item-title" aria-current={current ? "page" : undefined} draggable={false} {...pageLink(member.target)}><span className="list-title">{member.title}</span><span className="faint">{KIND[member.kind].label} · {member.detail}</span></a>}
      {conversation
        ? <ConversationMenu conversation={conversation} projects={projects.value?.projects ?? []} actions={conversationActions(conversation)} placing={{ project: project.id, folders: project.folders, folder }} />
        : <MemberMenu project={project.id} folders={project.folders} member={item} facts={{ folder, target: member.target, conversation: member.conversation, by: member.by }} />}
    </li>
    );
  };
  const editor = (label: string, placeholder = copy.contents.folderName) => (
    <form className="contents-folder-editor" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <input className="input" autoFocus aria-label={label} value={name} maxLength={80} placeholder={placeholder} onChange={(event) => setName(event.target.value)} onKeyDown={(event) => { if (event.key === "Escape") end(); }} />
      <button className="button small" disabled={busy || !name.trim()}>{editing?.kind === "rename" ? common.actions.rename : copy.contents.create}</button>
      <button type="button" className="button quiet small" onClick={end}>{common.actions.cancel}</button>
    </form>
  );
  const editorIn = (path: string) =>
    editing?.kind === "rename" && editing.path === path ? editor(copy.contents.renameFolder(path))
      : editing?.kind === "create" && editing.parent === path ? editor(path ? copy.contents.newFolderIn(path) : copy.contents.newFolderName)
      : editing?.kind === "note" && editing.folder === path ? editor(path ? copy.contents.newNoteIn(path) : copy.contents.newNoteName, copy.contents.noteName)
      : null;
  const folder = (path: string): ReactNode => {
    const inside = members.filter((member) => folderOf(member) === path);
    const children = project.folders.filter((other) => other.startsWith(`${path}/`) && !other.slice(path.length + 1).includes("/"));
    return (
      <DropTarget key={path} project={project.id} at={path} zone="contents">{(target, label) => (
        <details className="contents-folder" data-folder={path} open {...target}>
          <summary onContextMenu={openRowMenu}>
            <Icon name="folder" size={16} /><span className="contents-folder-name">{path.split("/").at(-1)}</span><span className="faint">{inside.length || children.length ? copy.count.items(inside.length) : copy.contents.empty}</span>
            {label ? <span className="drop-label" data-same={label === "Already here" || undefined}>{dropText(label)}</span> : null}
            <FolderMenu path={path} actions={folderActions} busy={busy} />
          </summary>
          {editorIn(path)}
          <div className="contents-folder-body">
            {children.map(folder)}
            {inside.length ? <ul className="contents-items">{inside.sort((a, b) => b.updated - a.updated).map(row)}</ul> : children.length ? null : <p className="faint contents-empty">{copy.contents.dragHere}</p>}
          </div>
        </details>
      )}</DropTarget>
    );
  };
  const root = members.filter((member) => folderOf(member) === ROOT);
  const draggingHere = dragging?.project === project.id;
  const tools = view === "folders" ? <>
    <button className="icon-button" title={copy.contents.newFolder} aria-label={copy.contents.newFolder} disabled={busy} onClick={() => begin({ kind: "create", parent: ROOT })}><NewIcon name="folder" /></button>
    <button className="icon-button" title={copy.contents.newConversationIn(project.name)} aria-label={copy.newConversation} onClick={() => onNewConversation(null)}><NewIcon name="chat" /></button>
    <button className="icon-button" title={copy.contents.newNoteHint} aria-label={copy.contents.newNote} disabled={busy} onClick={() => begin({ kind: "note", folder: ROOT })}><NewIcon name="file" /></button>
  </> : null;
  return (
    <Card className="project-contents" title={copy.contents.title} actions={<div className="row contents-tools">
      {reading ? null : <Segmented<"folders" | "type"> label={copy.contents.view} value={view} onChange={setView} options={[{ value: "folders", label: copy.contents.folders }, { value: "type", label: copy.contents.byType }]} />}
      {tools}
      {upload}
    </div>}>
      {view === "type" ? byType : <>
        {reading ? null : <p className="faint project-contents-intro">{copy.contents.intro}</p>}
        <ErrorNote error={error ?? outputs.error} />
        {outputs.value && outputs.value.total > OUTPUTS_READ ? <p className="faint">{copy.contents.newest(OUTPUTS_READ, outputs.value.total)}</p> : null}
        {draggingHere ? <DropTarget project={project.id} at={null} zone="contents-top">{(target, label) => (
          <div className="contents-root-drop" {...target}><Icon name="home" size={14} /> {label === "Already here" ? copy.contents.alreadyAtRoot : copy.contents.moveToRoot}</div>
        )}</DropTarget> : null}
        {editorIn(ROOT)}
        {project.folders.filter((path) => !path.includes("/")).map(folder)}
        <DropTarget project={project.id} at={null} zone="contents">{(target, label) => (
          <section className="contents-root" aria-label={copy.contents.atRoot} {...target}>
            <div className="contents-root-head"><span>{copy.contents.atRoot}</span>{label ? <span className="drop-label" data-same={label === "Already here" || undefined}>{dropText(label)}</span> : <span className="faint">{copy.count.items(root.length)}</span>}</div>
            {ORDER.map((kind) => {
              const shown = root.filter((member) => member.kind === kind).sort((a, b) => b.updated - a.updated);
              return shown.length ? <div key={kind} className="contents-kind"><h4>{KIND[kind].plural}</h4><ul className="contents-items">{shown.map(row)}</ul></div> : null;
            })}
            {!root.length ? <p className="faint contents-empty">{copy.contents.allInFolders}</p> : null}
          </section>
        )}</DropTarget>
      </>}
    </Card>
  );
}
