// What the user brought (Library: uploaded sources and the user's own notes) and the datasets agents read and test
// against. What agents produced is in Artifacts.

import type { SummaryCoverage } from "../../../src/shared/source-coverage.ts";
import { FactorsOnData } from "./Factors.tsx";
import { DataOperationLine, useDataOperations } from "./dataOperations.tsx";
import { useLayoutEffect, useRef, useState } from "react";
import { call, capability, type ConversationSummary, get, peek, upload } from "../api.ts";
import { Pending } from "../assets/Assets.tsx";
import { MarkdownDocument } from "../assets/FileContent.tsx";
import { navigate, pageLink, useNavigator } from "../router.ts";
import { StrategyList } from "../strategies/StrategyList.tsx";
import { Icon } from "../ui/icons.tsx";
import { Card, Details, Empty, ErrorNote, Page, SearchField, Segmented, Spinner, useLoad, when } from "../ui/kit.tsx";
import { percent } from "../ui/numbers.ts";
import { FileHolders } from "../ui/outputs.tsx";
import { indexName, sourceBadge, stamp } from "../ui/names.ts";
import { datasetName, disambiguateDatasetNames } from "../ui/sharedText.ts";
import { type Note, noteName, UsedIn, useProjectNames } from "../ui/projects.tsx";
import { useResourceText } from "../ui/resourceText.ts";
import { useViewState } from "../ui/viewState.ts";
import { ReaderAside, useAsideHosted } from "../ui/ReaderAside.tsx";
import { ResourceSource } from "../ui/ResourceSource.tsx";
import { type Original, originalAddress, originalOffer, sourceAddress, type ResourceSnapshot } from "../ui/resourceSource.ts";
import { AskAbout } from "../ui/AskAbout.tsx";
import { SkeletonCards, SkeletonRows } from "../ui/Skeleton.tsx";
import { qualityOf, runsFor } from "./datasetFacts.ts";
import { DataSources } from "./DataSources.tsx";
import { common } from "../i18n/common.ts";
import { data as copy } from "../i18n/data.ts";
import { localeTag } from "../i18n/locale.ts";
import { formatResourceSubtitle } from "../ui/reportLocale.ts";
import { wave3 } from "../i18n/wave3.ts";
import "./library.css";

/** Who a document belongs to in Documents (platform design §131): every project (""), not in a project ("none") or one
 * project's id. */
export type DocumentScope = string;

/** Documents' Materials view: uploads and saved web pages kept in the Library, with the projects that use each. An
 * upload while one project is in scope is added to that project too. */
export function MaterialList({ scope, query }: { scope: DocumentScope; query: string }) {
  const overview = useLoad(call<any>("workspace.overview"), []);
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const names = useProjectNames();
  const project = scope && scope !== "none" ? scope : undefined;
  const add = async (picked: File | undefined) => {
    if (!picked || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await upload(picked, false, project);
      overview.reload();
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };
  const all: any[] = overview.value?.resources ?? [];
  const words = query.trim().toLocaleLowerCase();
  const resources = all.filter((resource) => (scope === "none" ? !resource.projects?.length : project ? resource.projects?.includes(project) : true) && (!words || String(resource.title).toLocaleLowerCase().includes(words)));
  return (
    <Card title={overview.value ? copy.materials.count(resources.length) : copy.materials.title} actions={<>
      <input ref={file} type="file" accept=".pdf,.docx,.pptx,.md,.txt" hidden onChange={(event) => { const picked = event.target.files?.[0]; event.target.value = ""; void add(picked); }} />
      <button className="button secondary small" title={project ? (names.get(project) !== undefined ? copy.materials.uploadToNamed(names.get(project)!) : copy.materials.uploadToThis) : copy.materials.uploadHint} onClick={() => file.current?.click()} disabled={busy}>
        <Icon name="upload" size={15} />
        {busy ? copy.materials.uploading : copy.materials.upload}
      </button>
    </>}>
      <ErrorNote error={error} />
      <ErrorNote error={overview.error} />
      {overview.error ? <div className="row"><span className="faint">{overview.value ? copy.materials.lastLoaded : copy.materials.unreadable}</span><button className="button secondary small" disabled={overview.loading} onClick={overview.reload}>{copy.materials.retry}</button></div> : null}
      {overview.loading && !overview.value ? <SkeletonRows label={copy.materials.reading} count={5} /> : null}
      {overview.value && !overview.error && all.length === 0 ? <Empty title={copy.materials.none}>{copy.materials.noneHint}</Empty> : null}
      {overview.value && all.length > 0 && resources.length === 0 ? <div className="faint">{words ? copy.materials.noMatch : scope === "none" ? copy.materials.allInProjects : copy.materials.noneInProject}</div> : null}
      {resources.map((resource) => (
        <div key={resource.id} className="list-item resource-list-item" onClick={() => navigate({ page: "resource", params: { id: resource.id } })}>
          <span className="resource-list-icon"><Icon name={resource.metadata?.source_kind === "web" ? "link" : "file"} size={19} /></span>
          <span className="stack" style={{ gap: 2, minWidth: 0, flex: 1 }}>
            <a className="list-title resource-open" {...pageLink({ page: "resource", params: { id: resource.id } })}>{resource.title}</a>
            {/* A web page kept as a snapshot says where and when it was read (§67). */}
            {resource.metadata?.source_kind === "web" ? <span className="faint truncate">{webSource(resource.metadata)}</span> : null}
            <UsedIn projects={resource.projects} names={names} />
          </span>
          <span className="faint">
            {resource.sections ? <>{copy.materials.sections(resource.sections)}{resource.outline ? copy.materials.summarized(resource.outline.summarized) : ""}</> : copy.materials.notSplit}
          </span>
        </div>
      ))}
    </Card>
  );
}

/** Documents' Notes and files view (platform design §132): the notes the user wrote and the files agents wrote, by the
 * project or conversation they belong to, each saying which Artifacts hold it or that none does (a working file). The
 * platform's copies of Artifact texts are read as those Artifacts and are not listed again. A project's files are the
 * ones in its folder. */
export function NoteList({ scope, query: search }: { scope: DocumentScope; query: string }) {
  const names = useProjectNames();
  const notes = useLoad(get<{ files: Note[] }>("/api/files"), []);
  const conversations = useLoad(get<{ conversations: ConversationSummary[] }>("/api/conversations"), []);
  // A file outlives its conversation's archiving; its group still says which conversation it came from.
  const archived = useLoad(get<{ conversations: ConversationSummary[] }>("/api/conversations?archived=1"), []);
  const [view, setView] = useViewState<{ allGroups: boolean; expanded: Record<string, boolean> }>("library:notes", () => ({ allGroups: false, expanded: {} }));
  // Default to the user's own notes so intermediate agent working files don't clutter Documents; users can still inspect them via the toggle.
  const [author, setAuthor] = useViewState<"user" | "agent" | "all">("documents:files-by-v2", () => "user");
  const titles = new Map([...(archived.value?.conversations ?? []), ...(conversations.value?.conversations ?? [])].map((item) => [item.id, item.title]));
  const groups = new Map<string, Note[]>();
  const query = search.trim().toLocaleLowerCase();
  const scopedFiles = notes.value?.files?.filter((note) => {
    if (note.artifact) return false;
    const match = /^(projects|conversations)\/([^/]+)\//.exec(note.path);
    const key = match ? `${match[1]}/${match[2]}` : "";
    return !(scope === "none" ? match?.[1] === "projects" : scope ? key !== `projects/${scope}` : false);
  }) ?? [];
  const agentDraftsInScope = scopedFiles.filter((note) => note.by === "agent").length;
  for (const note of scopedFiles) {
    if (author !== "all" && note.by !== author) continue;
    const match = /^(projects|conversations)\/([^/]+)\//.exec(note.path);
    const key = match ? `${match[1]}/${match[2]}` : "";
    const context = match ? (match[1] === "projects" ? names.get(match[2]!) : titles.get(match[2]!)) ?? "" : "";
    if (query && !`${noteName(note.path, key || undefined)} ${context} ${note.path}`.toLocaleLowerCase().includes(query)) continue;
    groups.set(key, [...(groups.get(key) ?? []), note]);
  }
  const place = (key: string) => {
    const [kind, id] = key.split("/");
    if (!id) return <span>{copy.notes.libraryFiles}</span>;
    return (
      <a className="link-button" {...pageLink(kind === "projects" ? { page: "project", params: { id } } : { page: "conversation", params: { id } })}>
        {kind === "projects" ? names.get(id) ?? copy.notes.aProject : titles.get(id) ?? copy.notes.aConversation}
      </a>
    );
  };
  const rows = (items: Note[], key: string) => items.map((note) => (
    <div key={note.path} className="list-item document-file">
      <span className="stack" style={{ gap: 1, minWidth: 0, flex: 1 }}>
        <a className="list-title truncate" title={noteName(note.path, key || undefined)} {...pageLink({ page: "note", params: { path: note.path } })}>{noteName(note.path, key || undefined)}</a>
        <span className="faint truncate">{note.by === "agent" ? (note.held?.length ? copy.notes.agentFile : copy.notes.agentWorkingFile) : note.held?.length ? copy.notes.yoursHeld : copy.notes.yours}{note.by === "agent" || note.held?.length ? <FileHolders held={note.held ?? []} /> : null}</span>
      </span>
      <span className="faint">{when(note.modified)}</span>
    </div>
  ));
  const groupRows = (entries: [string, Note[]][]) => entries.map(([key, items]) => (
    <div key={key || "library"} className="choice-group">
      <div className="row between faint" style={{ paddingTop: 10 }}>{place(key)}<span>{copy.notes.files(items.length)}</span></div>
      {rows(items.slice(0, 5), key)}
      {items.length > 5 ? <Details title={copy.notes.moreFiles(items.length - 5)} open={view.expanded[key] ?? false} onOpenChange={(open) => setView((previous) => previous.expanded[key] === open ? previous : { ...previous, expanded: { ...previous.expanded, [key]: open } })}>{rows(items.slice(5), key)}</Details> : null}
    </div>
  ));
  const matching = [...groups.values()].reduce((total, items) => total + items.length, 0);
  return (
    <Card title={notes.value ? (query ? copy.notes.matching : (what: string) => what)(author === "user" ? copy.notes.notes(matching) : copy.notes.files(matching)) : copy.notes.title} actions={<Segmented<"user" | "agent" | "all"> label={copy.notes.writtenBy} value={author} onChange={setAuthor} options={[{ value: "user", label: copy.notes.yourNotes }, { value: "agent", label: copy.notes.agentDrafts }, { value: "all", label: copy.notes.all }]} />}>
      <ErrorNote error={notes.error} />
      {notes.error ? <div className="row wrap"><span className="faint">{notes.value ? copy.notes.lastLoaded : copy.notes.unreadable}</span><button className="button secondary small" disabled={notes.loading} onClick={notes.reload}>{notes.loading ? common.actions.retrying : copy.notes.retry}</button></div> : null}
      {notes.loading && !notes.value ? <Spinner /> : null}
      {notes.value && !notes.error && matching === 0 ? (
        <div className="row wrap between" style={{ gap: 8 }}>
          <span className="faint">{query ? copy.notes.noMatch : author === "agent" ? copy.notes.noAgentDrafts : scope === "none" ? copy.notes.allInProjects : scope ? copy.notes.noneInProject : copy.notes.none}</span>
          {!query && author === "user" && agentDraftsInScope > 0 ? (
            <button type="button" className="button secondary small" onClick={() => setAuthor("agent")}>
              {copy.notes.agentDrafts} ({agentDraftsInScope})
            </button>
          ) : null}
        </div>
      ) : null}
      {groupRows([...groups.entries()].slice(0, 5))}
      {groups.size > 5 ? <Details title={copy.notes.moreGroups(groups.size - 5)} open={view.allGroups} onOpenChange={(allGroups) => setView((previous) => previous.allGroups === allGroups ? previous : { ...previous, allGroups })}>{groupRows([...groups.entries()].slice(5))}</Details> : null}
    </Card>
  );
}

/** Where a web snapshot came from and when it was read, as one line. */
function webSource(metadata: { source_url?: string; read_at?: string }): string {
  const host = sourceAddress(metadata)?.hostname ?? copy.materials.sourceUnrecorded;
  return [host, metadata.read_at ? copy.materials.readOn(metadata.read_at.slice(0, 10)) : ""].filter(Boolean).join(" · ");
}

type OutlineNode = { id: string; title: string; level: number; kind?: string; summary?: string | null; summary_coverage?: SummaryCoverage | null };
type ResourceOutlinePage = {
  resource: ResourceSnapshot & { outline: { source: string; pages: number; figures: number } };
  nodes: OutlineNode[];
  figures: { id: string; title: string; page: number }[];
  total: number;
  next_offset: number | null;
};

export function Resource({ id, section, revision: requestedRevision }: { id: string; section?: string; revision?: string }) {
  const outline = useLoad(call<ResourceOutlinePage>("resource.outline", { resource_id: id, ...(requestedRevision ? { revision: requestedRevision } : {}), limit: 200 }), [id, requestedRevision]);
  const nodes = outline.value?.nodes ?? [];
  const current = section ?? nodes.find((node) => node.kind !== "front")?.id ?? nodes[0]?.id ?? "p1";
  const go = useNavigator();
  const open = (target: string) => go({ page: "resource", params: { id, section: target, ...(outline.value?.resource.revision ? { revision: outline.value.resource.revision } : {}) } }, true);
  const state = outline.value?.resource?.outline;
  const web = outline.value?.resource.metadata?.source_kind === "web";
  const markdown = web || state?.source === "markdown";
  const revision = outline.value?.resource?.revision as string | undefined;
  // In a project's canvas the contents sit in the canvas's side panel (§131 addendum) and the text takes the width.
  const hosted = useAsideHosted();
  return (
    <Page
      title={outline.value?.resource?.title ?? copy.reader.document}
      subtitle={state ? formatResourceSubtitle({ sections: outline.value!.total, figures: state.figures, pages: state.pages }, { sections: copy.materials.sections, figureEntries: copy.reader.figureEntries, pages: copy.reader.pages, extractedText: copy.reader.extractedText }) : undefined}
    >
      <ErrorNote error={outline.error} />
      {outline.error ? <button className="button secondary small" onClick={outline.reload}>{copy.reader.retryContents}</button> : null}
      {outline.value ? <ResourceSource resource={outline.value.resource} /> : null}
      <div className={hosted ? "reader aside-hosted" : "reader"}>
        <ReaderAside asideKey="Contents" label={copy.reader.contents}>{outline.value ? <ResourceContents key={`${id}:${revision}`} first={outline.value} current={current} onOpen={open} titled={!hosted} /> : <Card title={hosted ? undefined : copy.reader.contents}>{outline.loading ? <Spinner /> : <span className="faint">{copy.reader.contentsUnreadable}</span>}</Card>}</ReaderAside>
        {revision ? <ResourceBody id={id} title={outline.value?.resource?.title ?? copy.reader.document} revision={revision} section={current} markdown={markdown} web={web} original={outline.value?.resource?.original} /> : !outline.error ? <Card><Spinner /></Card> : null}
      </div>
    </Page>
  );
}

function ResourceContents({ first, current, onOpen, titled }: { first: ResourceOutlinePage; current: string; onOpen(section: string): void; titled: boolean }) {
  const { id, revision } = first.resource;
  const [view, setView] = useViewState<{ offsets: number[] }>(`resource-outline:${id}@${revision}`, () => ({ offsets: [0] }));
  const offset = view.offsets.at(-1)!;
  const query = (at: number) => call<ResourceOutlinePage>("resource.outline", { resource_id: id, revision, limit: 200, offset: at });
  // The parent already read the first page; only additional pages need another host request.
  const read = useLoad(offset === 0 ? () => Promise.resolve(first) : query(offset), [id, revision, offset, offset === 0 ? first : undefined]);
  const pages = [first];
  for (const at of view.offsets.slice(1)) {
    const part = peek(query(at));
    if (!part) break;
    pages.push(part);
  }
  const nodes = [...new Map(pages.flatMap((page) => page.nodes).map((node) => [node.id, node])).values()];
  const next = pages.at(-1)!.next_offset;
  const more = () => {
    if (read.loading || read.error || next === null) return;
    setView((previous) => previous.offsets.includes(next) ? previous : { offsets: [...previous.offsets, next] });
  };
  const figures = first.figures;
  const scroll = useRef<HTMLDivElement>(null);
  const restoring = useRef(false);
  const [position, setPosition] = useViewState<{ top: number; section?: string }>(`resource-outline-position:${id}@${revision}`, () => ({ top: 0 }));
  useLayoutEffect(() => {
    const box = scroll.current;
    if (!box) return;
    restoring.current = true;
    let top = position.top;
    box.scrollTop = top;
    const selected = position.section !== current ? box.querySelector<HTMLElement>('[aria-current="location"]') : null;
    if (selected) {
      const item = selected.getBoundingClientRect(), frame = box.getBoundingClientRect();
      if (item.top < frame.top || item.bottom > frame.bottom) top = Math.min(box.scrollHeight - box.clientHeight, Math.max(0, box.scrollTop + item.top - frame.top - 8));
    }
    // The assistant may still be narrowing this reader after it mounts. Keep the saved offset until it fits.
    const resize = new ResizeObserver(() => restore());
    const restore = () => {
      if (!restoring.current) return;
      box.scrollTop = top;
      if (Math.abs(box.scrollTop - top) >= 1) return;
      restoring.current = false;
      resize.disconnect();
      setPosition({ top: box.scrollTop, section: current });
    };
    const cancel = () => {
      restoring.current = false;
      resize.disconnect();
      setPosition({ top: box.scrollTop, section: current });
    };
    resize.observe(box);
    restore();
    const frame = requestAnimationFrame(restore);
    box.addEventListener("wheel", cancel, { passive: true });
    box.addEventListener("pointerdown", cancel);
    box.addEventListener("keydown", cancel);
    return () => { cancelAnimationFrame(frame); resize.disconnect(); restoring.current = true; box.removeEventListener("wheel", cancel); box.removeEventListener("pointerdown", cancel); box.removeEventListener("keydown", cancel); };
  }, [id, revision, current]);
  return (
  <Card title={titled ? copy.reader.contents : undefined}>
    <p className="faint" style={{ marginTop: 0 }}>{copy.reader.summariesNote}</p>
    <div className="resource-contents-scroll" role="region" aria-label={copy.reader.documentContents} tabIndex={0} ref={scroll} onScroll={(event) => { if (!restoring.current) { const top = event.currentTarget.scrollTop; setPosition((previous) => previous.top === top ? previous : { ...previous, top }); } }}>
    <div className="stack" style={{ gap: 2 }}>
      {nodes.map((node) => (
        <button
          key={node.id}
          className={`nav-item outline-item${node.id === current ? " active" : ""}`}
          style={{ paddingLeft: 10 + (node.level - 1) * 14 }}
          onClick={() => onOpen(node.id)}
          title={`${node.summary_coverage?.truncated ? copy.reader.openingExcerpt : ""}${node.summary ?? node.title}`}
          aria-current={node.id === current ? "location" : undefined}
        >
          <span className="outline-title">{node.kind === "front" ? copy.reader.frontMatter : node.title}</span>
          {node.summary ? <span className="outline-summary">{node.summary_coverage?.truncated ? <span className="faint">{copy.reader.openingExcerpt}</span> : null}{node.summary}</span> : null}
        </button>
      ))}
    </div>
    {first.total > 0 ? <div className="faint" style={{ margin: "10px" }}>{copy.reader.sectionsLoaded(nodes.length, first.total)}</div> : null}
    <ErrorNote error={read.error} />
    {read.error ? <button className="button secondary small" onClick={read.reload}>{copy.reader.retryMore}</button> : null}
    {next !== null ? <button className="button secondary small" disabled={read.loading || Boolean(read.error)} onClick={more}>{read.loading ? copy.reader.readingMore : copy.reader.moreSections}</button> : null}
    {figures.length ? (
      <>
        <h3 className="faint" style={{ margin: "16px 10px 6px" }}>{copy.reader.figureText}</h3>
        <div className="stack" style={{ gap: 2 }}>
          {figures.map((figure) => (
            <button key={figure.id} className={`nav-item outline-item${figure.id === current ? " active" : ""}`} aria-current={figure.id === current ? "location" : undefined} onClick={() => onOpen(figure.id)}>
              <span className="outline-title">{figure.title}</span>
              <span className="outline-summary">{copy.reader.page(figure.page)}</span>
            </button>
          ))}
        </div>
        {first.resource.outline.figures > figures.length ? <p className="faint">{copy.reader.figuresShown(figures.length, first.resource.outline.figures)}</p> : null}
      </>
    ) : null}
    </div>
  </Card>
  );
}

function ResourceBody({ id, title, revision, section, markdown, web, original }: { id: string; title: string; revision: string; section: string; markdown: boolean; web: boolean; original?: Original }) {
  const read = useResourceText({ id, revision, section, scope: "document-page" });
  const value = read.first;
  const span = (pages: number[]) => pages[0] === pages[1] ? copy.reader.page(pages[0]!) : copy.reader.pageSpan(pages[0]!, pages[1]!);
  // The original beside the extracted text (§161): a PDF opens at this section's first page.
  const offer = originalOffer(original);
  const [view, setView] = useViewState<"text" | "original">(`resource-view:${id}`, () => "text");
  const page = value?.pages?.[0] ?? 1;
  const shown = offer === "page" ? view : "text";
  const actions = offer === "page" ? <span className="row" style={{ gap: 8 }}>
    <Segmented<"text" | "original"> label={copy.reader.show} value={view} options={[{ value: "text", label: copy.reader.text }, { value: "original", label: copy.reader.originalPage }]} onChange={setView} />
    <a className="link-button" href={originalAddress(id, revision, page)} target="_blank" rel="noreferrer">{copy.reader.openOriginal} <Icon name="open" size={12} /></a>
  </span> : offer === "open" ? <a className="link-button" href={originalAddress(id, revision)} target="_blank" rel="noreferrer">{copy.reader.openOriginal} <Icon name="open" size={12} /></a>
    : offer === "download" ? <a className="link-button" href={originalAddress(id, revision)} download>{copy.reader.downloadOriginal} <Icon name="download" size={12} /></a> : undefined;
  return <Card title={value ? value.kind === "page" ? span(value.pages) : `${value.kind === "front" ? copy.reader.frontMatter : value.title} · ${span(value.pages)}` : undefined} actions={actions}>
    {shown === "original" ? <figure className="original-page">
      <iframe key={`${revision}:${page}`} src={originalAddress(id, revision, page, true)} title={copy.reader.originalFrame(page, title)} />
      <figcaption className="faint">{copy.reader.originalCaption(page)}</figcaption>
    </figure> : null}
    <ErrorNote error={read.error} />
    {read.error ? <button className="button secondary small" onClick={read.reload}>{copy.reader.retryText}</button> : null}
    {/* A passage of the source can be asked about, linked to this section (§158). */}
    {shown === "text" && read.text ? <AskAbout title={title} target={{ page: "resource", params: { id, section } }}>{markdown ? <div className="source-markdown"><MarkdownDocument text={read.text} pageTitle={value?.title} /></div> : <div className="source-text">{read.text}</div>}</AskAbout> : null}
    {read.loading ? <div className="row faint" role="status"><Spinner />{copy.reader.readingText}</div> : null}
    {read.next !== null ? <button className="button secondary small" style={{ marginTop: 12 }} disabled={read.loading || Boolean(read.error)} onClick={read.more}>{copy.reader.continueReading}</button> : null}
    {offer === "missing" ? <p className="faint">{copy.reader.originalMissing}</p> : null}
    {value && shown === "text" ? <p className="faint" style={{ marginBottom: 0 }}>{web ? copy.reader.webText : markdown ? copy.reader.markdownText : copy.reader.extracted}{read.next !== null ? copy.reader.moreRemains : copy.reader.sectionEnd}</p> : null}
  </Card>;
}

export function Data() {
  const overview = useLoad(call<any>("workspace.overview"), []);
  const [query, setQuery] = useViewState("data:query", () => "");
  // Snapshots only: a custom factor computed on a snapshot is in Factors, and its snapshot's page lists it (§47.5).
  const all: any[] = (overview.value?.datasets ?? []).filter((item: any) => !item.source?.derived);
  // Snapshots of one dataset (each refresh names the one before it) are one row: the newest, with how many came before.
  const byId = new Map(all.map((item) => [item.id, item]));
  const rootOf = (item: any): string => {
    if (item.source?.derived) return item.id;
    let current = item;
    const seen = new Set<string>();
    while (current.source?.previous && byId.has(current.source.previous) && !seen.has(current.id)) {
      seen.add(current.id);
      current = byId.get(current.source.previous);
    }
    return current.id;
  };
  const families = new Map<string, any[]>();
  for (const item of all) families.set(rootOf(item), [...(families.get(rootOf(item)) ?? []), item]);
  const datasets = [...families.values()].map((members) => {
    const sorted = [...members].sort((a, b) => String(b.end).localeCompare(String(a.end)));
    return { ...sorted[0], earlier: sorted.length - 1 };
  });
  const datasetLabels = disambiguateDatasetNames(all);
  const search = query.trim().toLocaleLowerCase();
  const matching = datasets.filter((item) => !search || `${datasetLabels.get(item.id) ?? datasetName(item.source, item.end)} ${item.source?.name ?? ""} ${sourceBadge(item.source).label} ${item.start} ${item.end} ${item.instruments}`.toLocaleLowerCase().includes(search));
  // One time axis for every dataset shown, so their coverage lines up (§150).
  const spans = matching.flatMap((dataset) => { const span = coverage(dataset.start, dataset.end); return span ? [span] : []; });
  const axis: [number, number] | undefined = spans.length ? [Math.min(...spans.map((item) => item[0])), Math.max(...spans.map((item) => item[1]))] : undefined;
  const names = useProjectNames();
  return (
    <Page title={common.pages.data}>
      <DataSources names={datasetLabels} onChanged={overview.reload} />
      <ErrorNote error={overview.error} />
      {overview.error ? <div className="row"><span className="faint">{overview.value ? copy.list.lastLoaded : copy.list.unreadable}</span><button className="button secondary small" disabled={overview.loading} onClick={overview.reload}>{overview.loading ? common.actions.retrying : copy.list.retry}</button></div> : null}
      <Card className="data-collection">
        <div className="data-collection-toolbar"><SearchField label={copy.list.search} placeholder={copy.list.searchHint} value={query} onChange={setQuery} />{overview.value ? <span className="faint" role="status">{search ? copy.list.datasetsMatching(matching.length, datasets.length) : copy.list.datasets(datasets.length)}</span> : null}</div>
        {!overview.value && !overview.error ? <SkeletonRows label={copy.list.reading} count={3} /> : null}
        {overview.value && !overview.error && datasets.length === 0 ? <Empty title={copy.list.none}>{copy.list.noneHint}</Empty> : null}
        {overview.value && !overview.error && datasets.length > 0 && !matching.length ? <Empty title={copy.list.noMatch}>{copy.list.noMatchHint}</Empty> : null}
        {matching.map((dataset) => {
          const badge = dataset.source?.derived ? { label: common.pages.factor, tone: "good" } : sourceBadge(dataset.source);
          const span = coverage(dataset.start, dataset.end);
          return (
            <div key={dataset.id} className="list-item data-list-item" onClick={() => navigate({ page: "dataset", params: { id: dataset.id } })}>
              <span className="data-list-icon"><Icon name="database" size={20} /></span>
              <span className="stack data-list-copy" style={{ gap: 4, minWidth: 0 }}>
                <a className="list-title resource-open" {...pageLink({ page: "dataset", params: { id: dataset.id } })}>{datasetLabels.get(dataset.id) ?? datasetName(dataset.source, dataset.end)}</a>
                {dataset.earlier ? <span className="faint">{copy.list.newestOf(dataset.earlier + 1)}</span> : null}
                <UsedIn projects={dataset.projects} names={names} />
              </span>
              <span className="data-list-meta">
                {span && axis ? <span className={`coverage-bar ${badge.tone}`} aria-hidden="true" title={`${stamp(dataset.start)} — ${stamp(dataset.end)}`}>
                  <span style={{ left: `${((span[0] - axis[0]) / (axis[1] - axis[0] || 1)) * 100}%`, width: `${Math.max(2, ((span[1] - span[0]) / (axis[1] - axis[0] || 1)) * 100)}%` }} />
                </span> : null}
                <span className="faint">
                  {copy.list.stocksSpan(dataset.instruments, stamp(dataset.start), stamp(dataset.end))}
                </span>
                <span className={`badge ${badge.tone}`}>{badge.label}</span>
              </span>
            </div>
          );
        })}
      </Card>
    </Page>
  );
}

/** A dataset's dates as times, when both are readable. */
function coverage(start?: string | null, end?: string | null): [number, number] | undefined {
  const from = start ? Date.parse(start) : NaN, to = end ? Date.parse(end) : NaN;
  return Number.isFinite(from) && Number.isFinite(to) && to >= from ? [from, to] : undefined;
}

/** The quality checks a dataset records, each read as its count and what it counted. */
const QUALITY: Record<string, (count: string) => string> = { duplicate_keys: copy.dataset.quality.duplicateKeys, nonfinite_ohlcv: copy.dataset.quality.nonfiniteOhlcv };

/** One dataset: what it holds and where it came from, how it relates to earlier and newer snapshots of the same data,
 * which studies use it, and for a custom factor what it measures. Downloaded market data can be brought up to date. */
/** A dataset's stocks, each opening its daily chart in Market (platform design §168); a long list is searched. */
function DatasetStocks({ dataset, instruments }: { dataset: string; instruments: string[] }) {
  const [search, setSearch] = useState("");
  const FIRST = 48;
  const sorted = [...instruments].sort();
  const matching = search ? sorted.filter((code) => code.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase())) : sorted;
  const [all, setAll] = useState(false);
  const shown = search || all ? matching : matching.slice(0, FIRST);
  return (
    <Card title={copy.stocks.title} actions={sorted.length > FIRST ? <SearchField label={copy.stocks.find} placeholder={copy.stocks.find} value={search} onChange={setSearch} className="dataset-stocks-search" /> : undefined}>
      <p className="faint dataset-stocks-note">{copy.stocks.note}</p>
      <div className="dataset-stocks">
        {shown.map((code) => <a key={code} className="dataset-stock" {...pageLink({ page: "market", params: { dataset, symbol: code } })}>{code}</a>)}
      </div>
      {search && !matching.length ? <p className="faint">{copy.stocks.noMatch(search)}</p> : null}
      {!search && sorted.length > FIRST ? <button className="button quiet small" onClick={() => setAll(!all)}>{all ? copy.stocks.showFirst(FIRST) : copy.stocks.showAll(sorted.length)}</button> : null}
    </Card>
  );
}

export function Dataset({ id }: { id: string }) {
  const described = useLoad(call<any>("data.describe", { dataset: id }), [id]);
  const [view, setView] = useViewState<{ busy: boolean; error?: unknown; reportsExpanded?: boolean }>(`dataset:${id}`, () => ({ busy: false }));
  const { busy, error } = view;
  const value = described.value;
  const source = value?.source ?? {};
  const derived = source.derived;
  const badge = sourceBadge(value?.source);
  const fields: string[] = [...(value?.columns ?? []).filter((name: string) => !["date", "instrument"].includes(name)), ...(value?.attributes?.fields ?? [])];
  const refreshable = source.kind === "public" && source.retrieved_at && !derived && !source.derived_from;
  const snapshots: { id: string; end: string }[] = value?.snapshots ?? [];
  const newer = snapshots.length && snapshots.at(-1)!.id !== id ? snapshots.at(-1) : undefined;
  // A refresh of this data, started here or anywhere else, shows while it runs; when it ends the page reads the data
  // again, so the snapshot it made is listed (§229).
  const family = new Set([id, ...snapshots.map((snapshot) => snapshot.id)]);
  const operations = useDataOperations((ended) => { if (ended.kind === "refresh" && ended.dataset && family.has(ended.dataset)) described.reload(); }, busy);
  const refreshing = operations.find((operation) => operation.kind === "refresh" && operation.dataset && family.has(operation.dataset));
  const refresh = async () => {
    if (busy || described.error || !value) return;
    const origin = location.pathname + location.search;
    setView((previous) => ({ ...previous, busy: true, error: undefined }));
    try {
      const result = await capability<{ id: string }>("data.refresh", { dataset: newer?.id ?? id });
      if (location.pathname + location.search === origin) navigate({ page: "dataset", params: { id: result.id } });
    } catch (failure) {
      setView((previous) => ({ ...previous, error: failure }));
    } finally {
      setView((previous) => ({ ...previous, busy: false }));
    }
  };
  const provenance: [string, string][] = value
    ? [
        // The source names its index by the data provider's code; the reader knows it by its name.
        // A simulated source is told by its kind, never by its badge's words.
        [copy.dataset.source, source.kind === "simulated" ? copy.dataset.generatedLocally : source.name && source.index ? String(source.name).replace(`(${String(source.index).toUpperCase()})`, `(${indexName(String(source.index))})`) : (source.name ?? "—")],
        ...(source.sources?.prices ? [[copy.dataset.pricesFrom, Object.entries(source.sources.prices as Record<string, number>).filter(([, n]) => n).map(([name, n]) => copy.dataset.providerStocks((copy.dataset.providers as Record<string, string>)[name] ?? name, n)).join(copy.separator)] as [string, string]] : []),
        ...(source.retrieved_at ? [[copy.dataset.downloaded, when(Date.parse(source.retrieved_at) / 1000)] as [string, string]] : []),
        ...(source.index ? [[copy.dataset.universe, copy.dataset.indexMembers(indexName(String(source.index)))] as [string, string]] : source.kind === "public" ? [[copy.dataset.universe, copy.dataset.namedStocks] as [string, string]] : []),
        ...(source.adjustment === "raw" ? [[copy.dataset.prices, copy.dataset.asTraded] as [string, string]] : []),
        ...(source.cross_check?.agreement != null ? [[copy.dataset.crossCheck, copy.dataset.closesAgree(percent(source.cross_check.agreement, 1), (source.cross_check.days_compared ?? source.cross_check.sessions_compared)?.toLocaleString(localeTag), source.cross_check.against ?? undefined)] as [string, string]] : []),
        // Tonghuashun's own dividend, bonus and rights events, checked against the adjustment factors in use (§190).
        ...(source.cross_check?.corporate_actions?.events_compared ? [[copy.dataset.adjustmentEvents, `${source.cross_check.corporate_actions.events_compared === 1 ? (source.cross_check.corporate_actions.agreement === 1 ? copy.dataset.oneEventAgrees : copy.dataset.oneEventDiffers) : copy.dataset.eventsAgree(percent(source.cross_check.corporate_actions.agreement, 1), source.cross_check.corporate_actions.events_compared.toLocaleString(localeTag))}${source.cross_check.corporate_actions.unchecked_count ? copy.dataset.eventsUnchecked(source.cross_check.corporate_actions.unchecked_count) : ""}`] as [string, string]] : []),
        ...(source.missing_instruments?.length ? [[copy.dataset.missing, copy.dataset.stocks(source.missing_instruments.length)] as [string, string]] : []),
      ]
    : [];
  const continuity = source.continuity;
  return (
    <Page
      title={value ? (derived ? copy.dataset.factorTitle(derived.field) : datasetName(value.source, value.end)) : common.pages.dataset}
      subtitle={value ? <span className="dataset-subtitle"><span className={`badge ${badge.tone}`}>{badge.label}</span><span>{copy.list.stocksSpan(value.instruments.length, stamp(value.start), stamp(value.end))}</span></span> : undefined}
      actions={
        refreshable ? (
          <button className="button secondary" disabled={busy || Boolean(refreshing) || Boolean(described.error)} onClick={() => void refresh()}>
            {busy || refreshing ? copy.dataset.bringingUpToDate : copy.dataset.bringUpToDate}
          </button>
        ) : undefined
      }
    >
      {refreshing && value ? <DataOperationLine operation={refreshing} name={datasetName(value.source)} /> : null}
      <ErrorNote error={described.error} />
      <ErrorNote error={error} />
      {described.error ? <div className="row" style={{ marginBottom: 12 }}>{value ? <span className="faint">{copy.dataset.lastLoaded}</span> : null}<button className="button secondary small" onClick={described.reload}>{copy.dataset.retry}</button></div> : null}
      {!value && described.loading ? <SkeletonCards label={copy.dataset.reading} count={2} /> : null}
      {value ? (
        <>
          {source.kind === "simulated" ? <div className="notice-bar dataset-basis">{copy.dataset.simulatedBasis}</div> : null}
          {derived ? (
            <Card title={copy.dataset.measures}>
              <p className="muted" style={{ marginTop: 0 }}>{derived.description}</p>
              <div className="faint">
                {copy.dataset.derivedBefore(derived.field)}
                <a className="link-button" {...pageLink({ page: "dataset", params: { id: derived.from } })}>
                  {copy.dataset.derivedLink}
                </a>
                {copy.dataset.derivedAfter}
              </div>
            </Card>
          ) : null}
          {newer ? (
            <div className="notice-bar">
              {copy.dataset.newer(stamp(newer.end))}
              <a className="link-button" {...pageLink({ page: "dataset", params: { id: newer.id } })}>
                {copy.dataset.openIt}
              </a>
            </div>
          ) : null}
          {/* The dataset's lead figures first (§164); the details follow in the cards below. */}
          <dl className="dataset-stats">
            <div><dt>{copy.dataset.statStocks}</dt><dd>{value.instruments.length.toLocaleString(localeTag)}</dd></div>
            <div><dt>{copy.dataset.records}</dt><dd>{value.rows.toLocaleString(localeTag)}</dd><span>{copy.dataset.rows}</span></div>
            <div><dt>{copy.dataset.runs}</dt><dd>{runsFor(value.start, value.end)}</dd><span>{stamp(value.start)} — {stamp(value.end)}</span></div>
            {(() => {
              const quality = qualityOf(value.quality, Object.keys(QUALITY));
              return <div className={quality === "clean" ? "good" : quality === "found" ? "warn" : ""}><dt>{copy.dataset.qualityChecks}</dt><dd>{quality === "clean" ? copy.dataset.clean : quality === "found" ? copy.dataset.foundIssues : copy.dataset.notRecorded}</dd><span>{Object.entries(QUALITY).map(([key, counted]) => counted(`${value.quality?.[key] ?? "—"}`)).join(" · ")}</span></div>;
            })()}
          </dl>
          <div className="grid two">
            <Card title={copy.dataset.origin}>
              <dl className="facts">
                {provenance.map(([label, text]) => (
                  <div key={label} style={{ display: "contents" }}>
                    <dt>{label}</dt>
                    <dd>{text}</dd>
                  </div>
                ))}
              </dl>
            </Card>
            <Card title={copy.dataset.contents}>
              <dl className="facts">
                <dt>{copy.dataset.fields}</dt>
                <dd className="row wrap" style={{ gap: 4 }}>
                  {fields.map((name) => (
                    <span key={name} className="badge">{name}</span>
                  ))}
                </dd>
                {value.quality?.survivorship_status ? (
                  <>
                    <dt>{wave3.library.survivorshipLabel}</dt>
                    <dd data-dataset-survivorship="true">
                      <span className={`badge ${String(value.quality.survivorship_status).includes("survivorship_free") ? "good" : "warn"}`}>
                        {wave3.library.survivorshipStatus(String(value.quality.survivorship_status))}
                      </span>
                    </dd>
                  </>
                ) : null}
                {value.quality?.field_pit && Object.keys(value.quality.field_pit).length > 0 ? (
                  <>
                    <dt>{wave3.library.pitGradesTitle}</dt>
                    <dd className="row wrap" style={{ gap: 4 }} data-dataset-field-pit="true">
                      {Object.entries(value.quality.field_pit as Record<string, { pit_grade?: string; pit_eligible?: boolean } | string>).map(([field, info]) => {
                        const grade = typeof info === "string" ? info : info?.pit_grade ?? "unknown";
                        const eligible = typeof info === "object" && info !== null ? info.pit_eligible !== false : !/current_only|missing/i.test(grade);
                        const labelField = wave3.library.fieldName(field);
                        const labelGrade = wave3.library.pitGrade(grade);
                        return (
                          <span key={field} className={`badge ${eligible ? "good" : "warn"}`} title={`${labelField}: ${labelGrade}`}>
                            {labelField}: {labelGrade}
                          </span>
                        );
                      })}
                    </dd>
                  </>
                ) : null}
              </dl>
            </Card>
          </div>
          {!derived && value.instruments.length ? <DatasetStocks dataset={id} instruments={value.instruments} /> : null}
          {source.limitations?.length ? <Card className="dataset-limitations" title={copy.dataset.limitations}><ul className="findings">{source.limitations.map((text: string) => <li key={text}>{text}</li>)}</ul></Card> : null}
          {snapshots.length > 1 ? (
            <Card title={copy.dataset.snapshots}>
              <div className="history-scroll" role="region" aria-label={copy.dataset.snapshots} tabIndex={0}>
              {[...snapshots].reverse().map((snapshot) => (
                <a key={snapshot.id} className={`list-item dataset-object-link${snapshot.id === id ? " current" : ""}`} aria-current={snapshot.id === id ? "page" : undefined} {...pageLink({ page: "dataset", params: { id: snapshot.id } })}>
                  <span className="list-title">{copy.dataset.to(stamp(snapshot.end))}</span>
                  <span className="faint">{snapshot.id === id ? copy.dataset.thisSnapshot : ""}</span>
                </a>
              ))}
              </div>
              {continuity ? (
                <div className="faint" style={{ marginTop: 8 }}>
                  {copy.dataset.continuity(continuity.compared.toLocaleString(localeTag), continuity.differ ? continuity.differ.toLocaleString(localeTag) : null, continuity.missing ? continuity.missing.toLocaleString(localeTag) : null)}
                  {continuity.examples?.length ? copy.dataset.continuityExample(continuity.examples[0].instrument, continuity.examples[0].date, `${continuity.examples[0].before}`, `${continuity.examples[0].after}`) : ""}
                </div>
              ) : null}
            </Card>
          ) : null}
          {value.strategies?.length ? (
            <Card title={copy.dataset.strategies}>
              {value.strategies.map((item: { strategy: string; name: string; dataset?: string }) => {
                const chosen = snapshots.find((snapshot) => snapshot.id === item.dataset);
                return (
                  <a key={item.strategy} className="list-item dataset-object-link" {...pageLink({ page: "strategy", params: { id: item.strategy } })}>
                    <span className="list-title truncate">{item.name}</span>
                    <span className="faint nowrap">{item.dataset === id ? copy.dataset.chosenHere : chosen ? copy.dataset.chosenOn(stamp(chosen.end)) : copy.dataset.chosenOnData}</span>
                  </a>
                );
              })}
            </Card>
          ) : null}
          <Card title={copy.dataset.reports}>
            {value.studies?.length ? null : <div className="faint">{copy.dataset.noReports}</div>}
            {(view.reportsExpanded ? value.studies ?? [] : (value.studies ?? []).slice(0, 5)).map((study: any) => (
              <a key={study.study_id} className="list-item dataset-object-link" {...pageLink({ page: "study", params: { id: study.study_id } })}>
                <span className="stack" style={{ gap: 2, minWidth: 0 }}>
                  <span className="list-title">{study.title}</span>
                  {study.verdict ? <span className="faint ellipsis-2">{study.verdict}</span> : null}
                </span>
                <span className="faint nowrap">{when(study.created)}</span>
              </a>
            ))}
            {(value.studies?.length ?? 0) > 5 ? <button className="button quiet small" aria-expanded={Boolean(view.reportsExpanded)} onClick={() => setView((previous) => ({ ...previous, reportsExpanded: !previous.reportsExpanded }))}>{view.reportsExpanded ? copy.dataset.fewerReports : copy.dataset.allReports(value.studies.length)}</button> : null}
            {value.studies_total > (value.studies?.length ?? 0) ? <div className="faint" style={{ marginTop: 8 }}>{copy.dataset.recentBefore(value.studies.length, value.studies_total)}<a {...pageLink({ page: "artifacts", params: {} })}>{copy.dataset.browseArtifacts}</a>{copy.dataset.recentAfter}</div> : null}
          </Card>
        </>
      ) : null}
      <FactorsOnData dataset={id} />
    </Page>
  );
}

/** Adopted strategies and strategy candidates waiting for the user. */
export function Strategies({ from }: { from?: string }) {
  const overview = useLoad(call<any>("workspace.overview"), []);
  const [error, setError] = useState<unknown>();
  const assets = (overview.value?.assets ?? []).filter((asset: any) => asset.kind === "strategy");
  return (
    <Page
      title={common.pages.strategies}
      actions={from ? (
        <a className="button quiet small" {...pageLink({ page: "study", params: { id: from } })}>
          <Icon name="open" size={13} /> {copy.strategies.backToReport}
        </a>
      ) : undefined}
    >
      <ErrorNote error={error ?? overview.error} />
      {/* Next versions of a strategy wait on its page; new strategies wait here. Telling them apart takes the adopted
          strategies, so neither shows before those are known. */}
      {overview.value ? (
        <>
          <Pending title={copy.strategies.proposals} quiet kinds={["strategy"]} exclude={(item) => item.parent !== null && assets.some((asset: any) => asset.id === item.asset_id)} onChange={overview.reload} onError={setError} />
          <StrategyList assets={assets} />
        </>
      ) : overview.error ? null : (
        <Spinner />
      )}
    </Page>
  );
}
