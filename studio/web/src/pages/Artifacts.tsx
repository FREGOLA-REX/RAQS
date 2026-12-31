// Artifacts: everything agents delivered (platform design §46, product design §15.6), as agents keep it: the user reads
// it, asks an agent to change it, or adds a copy of their own to the Library. Each output points back to the
// conversation and project it came from, carries what its work made, and opens at its own page. Told apart only by
// whether the platform measured its numbers; grouped by conversation and pinned as the user likes. Filtered and paged on
// the server.

import { useEffect, useMemo, useRef, useState } from "react";
import { isOriginalEvidenceHandle } from "../../../src/shared/references.ts";
import { parseWorkFileRef, parseWorkResultRef } from "../../../src/shared/work-result.ts";
import { get, patchQuery, request } from "../api.ts";
import { documentBody } from "../assets/content.ts";
import { FileContent, MarkdownDocument } from "../assets/FileContent.tsx";
import { parseAssetVersionReference } from "../chat/assetReference.ts";
import { RankingTable } from "../chat/cards.tsx";
import { extractHeadings } from "../chat/format.ts";
import { Markdown, MarkdownOutline } from "../chat/Markdown.tsx";
import { Evidence } from "../chat/Evidence.tsx";
import { kindBadgeOf } from "../viewer/kind.ts";
import { useWorkspaceNames } from "../chat/Work.tsx";
import { pageLink, urlOf, useNavigator, useRoute } from "../router.ts";
import { AttachmentChip, ChipRow, FileChip, ResearchReportBanner } from "../ui/chips.tsx";
import { ExportMenu, FileDownload, outputDocument } from "../ui/Export.tsx";
import { Icon } from "../ui/icons.tsx";
import { Card, Details, Empty, ErrorNote, Page, Segmented, Spinner, useLoad, when } from "../ui/kit.tsx";
import { LibraryCopy } from "../ui/LibraryCopy.tsx";
import { CopyText } from "../ui/CopyText.tsx";
import { ReadAloud } from "../ui/ReadAloud.tsx";
import { type Attachment, KEPT, locate, type OutputItem, OutputLabels, OutputLine, type OutputPage, OutputSource, PinButton, singleStudyAttachment } from "../ui/outputs.tsx";
import { ProcessRail, processSummary, Selected } from "../ui/process.tsx";
import { useViewState } from "../ui/viewState.ts";
import { UsedIn, useProjectNames } from "../ui/projects.tsx";
import { sourceTarget } from "../ui/resourceSource.ts";
import { AskAbout } from "../ui/AskAbout.tsx";
import { type AsideKey, ReaderAside, useAsideHosted } from "../ui/ReaderAside.tsx";
import { SkeletonRows } from "../ui/Skeleton.tsx";
import { common } from "../i18n/common.ts";
import { projects } from "../i18n/projects.ts";

const list = projects.artifacts;
const copy = projects.artifact;

const PAGE = 50;

type Shown = "all" | "backtested" | "pinned";
type Listed = { outputs: OutputItem[]; total: number; next_offset: number | null };

/** One output in the list of every project's outputs: where it is used, its pin, and a copy to the Library. */
function OutputRow({ item, names, onPinned, showConversation }: { item: OutputItem; names: Map<string, string>; onPinned(pinned: boolean): void; showConversation: boolean }) {
  return (
    <OutputLine
      item={item}
      showConversation={showConversation}
      extra={
        <div className="row-actions">
          <UsedIn projects={item.projects} names={names} />
          <PinButton id={item.id} pinned={item.pinned} onChange={onPinned} />
          <LibraryCopy source={{ output: item.id }} className="link-button row-action" />
        </div>
      }
    />
  );
}

/** Rows grouped by the conversation they came from, in the order the newest of each arrived. */
function byConversation(rows: OutputItem[]): { key: string; title: string; conversation: string | null; rows: OutputItem[] }[] {
  const groups = new Map<string, { key: string; title: string; conversation: string | null; rows: OutputItem[] }>();
  for (const row of rows) {
    const key = row.from?.title ? row.from.conversation : row.source.conversation_removed ? "removed" : "elsewhere";
    const group = groups.get(key) ?? { key, title: row.from?.title ?? (row.source.conversation_removed ? list.deletedConversations : list.noConversation), conversation: row.from?.title ? row.from.conversation : null, rows: [] };
    group.rows.push(row);
    groups.set(key, group);
  }
  return [...groups.values()];
}

/** Documents' Artifacts view (platform design §131): the search and scope are the page's; the filters, grouping and
 * paging are this list's. `scope` is every project (""), not in a project ("none") or one project's id. */
export function ArtifactList({ scope: project, query }: { scope: string; query: string }) {
  // The reader's filters stay when they open an artifact and come back.
  const [shown, setShown] = useViewState<Shown>("artifacts:shown", () => "all");
  const [grouped, setGrouped] = useViewState("artifacts:grouped", () => true);
  const [kept, setKept] = useViewState("artifacts:kept", () => false);
  const [openGroups, setOpenGroups] = useViewState<Record<string, boolean>>("artifacts:open-groups", () => ({}));
  const [reading, setReading] = useState({ query, shown, project, kept });
  const filterKey = JSON.stringify([reading.query.trim(), reading.shown, reading.project, reading.kept]);
  const [offsets, setOffsets] = useViewState<number[]>(`artifacts:pages:${filterKey}`, () => [0]);
  const offset = offsets.at(-1)!;
  const params = new URLSearchParams({ limit: String(PAGE), offset: String(offset), ...(reading.query.trim() ? { query: reading.query.trim() } : {}), ...(reading.shown === "backtested" ? { label: "backtested" } : reading.shown === "pinned" ? { pinned: "true" } : {}), ...(reading.project === "none" ? { unfiled: "true" } : reading.project ? { project: reading.project } : {}), ...(reading.kept ? { kept: "true" } : {}) });
  const page = get<Listed>(`/api/outputs?${params}`);
  const loaded = useLoad(page, [filterKey, offset]);
  const ready = query === reading.query && shown === reading.shown && project === reading.project && kept === reading.kept;
  const rows = ready ? loaded.value?.outputs : undefined;
  const next = ready ? loaded.value?.next_offset ?? null : null;
  const total = ready ? loaded.value?.total ?? 0 : 0;
  const busy = !ready || loaded.loading;
  const names = useProjectNames();
  // The shared reader fences old filter responses. Only typing is debounced, and rows never borrow another filter.
  useEffect(() => {
    const timer = setTimeout(() => setReading({ query, shown, project, kept }), query === reading.query ? 0 : 300);
    return () => clearTimeout(timer);
  }, [query, shown, project, kept]);
  const pinned = (id: string) => (value: boolean) => {
    patchQuery(page, (current) => ({ ...current, outputs: shown === "pinned" && !value ? current.outputs.filter((row) => row.id !== id) : current.outputs.map((row) => row.id === id ? { ...row, pinned: value } : row) }));
    // Refresh counts from the host; an unpin can shift every offset in the Pinned filter.
    if (shown === "pinned" && !value && offset !== 0) setOffsets([0]);
    loaded.reload();
  };
  const filtered = shown !== "all" || Boolean(project) || Boolean(query) || kept;
  const table = (items: OutputItem[], showConversation = true) => (
    <table className="table">
      <tbody>
        {items.map((item) => (
          <OutputRow key={item.id} item={item} names={names} onPinned={pinned(item.id)} showConversation={showConversation} />
        ))}
      </tbody>
    </table>
  );
  return (
    <div className="artifact-collection">
      <div className="artifact-filters">
        <Segmented<Shown> label={list.filter} value={shown} onChange={setShown} options={[{ value: "all", label: list.all }, { value: "backtested", label: list.backtested }, { value: "pinned", label: list.pinned }]} />
          <label className="check-label">
            <input type="checkbox" checked={grouped} onChange={(event) => setGrouped(event.target.checked)} /> {list.group}
          </label>
          <label className="check-label" title={list.keptHint}>
            <input type="checkbox" checked={kept} onChange={(event) => setKept(event.target.checked)} /> {list.showKept}
          </label>
      </div>
      <ErrorNote error={ready ? loaded.error : undefined} />
      {ready && loaded.error ? <div className="row wrap"><span className="faint">{rows ? list.lastPage : list.unreadable}</span><button className="button secondary small" disabled={loaded.loading} onClick={loaded.reload}>{loaded.loading ? common.actions.retrying : list.retry}</button></div> : null}
        <div className="artifact-results">
        {busy && rows ? <div className="row faint" role="status"><Spinner />{list.updating}</div> : busy ? <SkeletonRows label={list.reading} count={5} /> : null}
        {rows !== undefined && rows.length === 0 && !loaded.error && !busy ? (
          offset > 0 ? <div className="faint">{list.pageEmpty}</div> : filtered ? <div className="faint">{shown === "pinned" && !query && !project ? list.nothingPinned : list.nothingMatches}</div> : <Empty title={list.empty}>{list.emptyNote}</Empty>
        ) : null}
        {grouped && rows?.length
          ? byConversation(rows).map((group, index) => (
              <details key={group.key} className="artifact-group" open={openGroups[`${filterKey}:${group.key}`] ?? (Boolean(query.trim()) || index === 0)} onToggle={(event) => { const open = event.currentTarget.open; setOpenGroups((previous) => previous[`${filterKey}:${group.key}`] === open ? previous : { ...previous, [`${filterKey}:${group.key}`]: open }); }}>
                <summary className="artifact-group-head">
                  <span className="artifact-group-icon"><Icon name="chat" size={17} /></span>
                  {/* What the conversation delivered, before it is opened: its labels and when it last delivered (§164). */}
                  <span className="artifact-group-title">{group.title}<span className="artifact-group-meta">{[...new Set(group.rows.flatMap((row) => row.labels))].slice(0, 2).map((label) => <OutputLabels key={label} item={{ labels: [label] }} />)}<span className="faint">{list.latest(when(Math.max(...group.rows.map((row) => row.updated)), true))}</span></span></span>
                  <span className="artifact-group-count">{list.groupCount(group.rows.length)}{total > (rows?.length ?? 0) ? list.inThisPage : ""}</span>
                  <Icon name="chevron" size={14} />
                </summary>
                <div className="artifact-group-body">
                  {group.conversation ? <div className="artifact-group-source"><span>{list.deliveredHere}</span><a className="link-button small" {...pageLink({ page: "conversation", params: { id: group.conversation } })}>{list.openConversation} <Icon name="open" size={12} /></a></div> : null}
                  {table(group.rows, !group.conversation)}
                </div>
              </details>
            ))
          : table(rows ?? [])}
        {ready && (rows || offsets.length > 1) ? <div className="row between wrap" style={{ marginTop: 12 }}>
          <span className="faint" role="status">{rows?.length ? projects.range(offset + 1, offset + rows.length, total) : busy ? list.readingPage : ""}</span>
          {offsets.length > 1 || next !== null ? <div className="row"><button className="button secondary small" disabled={offsets.length === 1} onClick={() => setOffsets((previous) => previous.at(-1) === offset ? previous.slice(0, -1) : previous)}>{list.previous}</button><button className="button secondary small" disabled={busy || !!loaded.error || next === null} onClick={() => { if (next !== null && next > offset) setOffsets((previous) => previous.at(-1) === offset ? [...previous, next] : previous); }}>{list.next}</button></div> : null}
        </div> : null}
        </div>
    </div>
  );
}

/** An earlier version of an output's text, read where its version is listed. */
function EarlierVersion({ output, sha, path, format }: { output: string; sha: string; path: string | null; format: OutputPage["format"] }) {
  const [open, setOpen] = useViewState(`artifact-version:${JSON.stringify([output, sha])}`, () => false);
  const read = useLoad<{ text: string } | undefined>(open ? get<{ text: string }>(`/api/outputs/${output}/versions/${sha}`) : async () => undefined, [open, output, sha]);
  return (
    <details className="more" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{copy.readVersion}</summary>
      <ErrorNote error={read.error} />
      {read.error ? <div className="row wrap"><span className="faint">{read.value ? copy.lastVersion : copy.versionUnreadable}</span><button className="button secondary small" disabled={read.loading} onClick={read.reload}>{copy.retryVersion}</button></div> : null}
      {read.value ? (format && format !== "markdown" ? <FileContent path={path ?? copy.savedVersion} format={format} text={read.value.text} source={false} /> : <Markdown text={read.value.text} />) : open && read.loading ? <Spinner /> : null}
    </details>
  );
}

const VERSION_BY: Record<string, string> = copy.versionBy;

/** Inline reader for a historical publication file attachment whose workspace copy has since changed or been removed. */
function PublishedFileModal({ file, onClose }: { file: { title: string; path: string; url: string }; onClose(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const routeUrl = urlOf(useRoute());
  const openedAtRoute = useRef(routeUrl);
  useEffect(() => { dialog.current?.showModal(); }, []);
  useEffect(() => {
    if (routeUrl !== openedAtRoute.current && dialog.current?.open) dialog.current.close();
  }, [routeUrl]);
  const read = useLoad(async () => {
    const response = await fetch(file.url);
    if (!response.ok) throw new Error(copy.snapshotUnreadable);
    return await response.text();
  }, [file.url]);
  return (
    <dialog ref={dialog} className="reader-dialog evidence-dialog" aria-labelledby="published-file-title" onClose={onClose}>
      <div className="row between wrap" style={{ gap: 8 }}>
        <div className="row wrap" style={{ gap: 8 }}>
          <h2 id="published-file-title" className="card-title">{file.title}</h2>
          <span className="badge">{copy.publishedSnapshot}</span>
        </div>
        <div className="row" style={{ gap: 6 }}>
          <a className="button secondary small" href={file.url} download><Icon name="download" size={13} /> {copy.download}</a>
          <button className="button quiet small" onClick={() => dialog.current?.close()}>{common.actions.close}</button>
        </div>
      </div>
      <p className="faint">{copy.snapshotNote}</p>
      <ErrorNote error={read.error} />
      {read.loading && read.value === undefined ? <span className="row faint" role="status"><Spinner />{copy.readingFile}</span> : null}
      {read.value !== undefined ? <FileContent path={file.path} text={read.value} source={false} showSource compactBar /> : null}
    </dialog>
  );
}

const isOriginalEvidenceRef = (handle: string): boolean =>
  isOriginalEvidenceHandle(handle) || Boolean(parseAssetVersionReference(handle));

/** One unified Artifact page for both live current view and exact immutable publication snapshots (?publication=pub-...).
 *  When ?publication= is given, body, attachments, evidence and exports lock strictly to that snapshot while retaining
 *  full object provenance, actions, process and semantic evidence labels. */
export function Artifact({ id, publication }: { id: string; publication?: string }) {
  const apiUrl = `/api/outputs/${id}${publication ? `?publication=${encodeURIComponent(publication)}` : ""}`;
  const loaded = useLoad(get<OutputPage>(apiUrl), [apiUrl]);
  const names = useProjectNames();
  const go = useNavigator();
  const [error, setError] = useState<unknown>();
  const [reference, setReference] = useState<string>();
  const [snapshotFile, setSnapshotFile] = useState<{ title: string; path: string; url: string }>();
  const [viewMode, setViewMode] = useState<"preview" | "source">("preview");
  useEffect(() => {
    setReference(undefined);
    setSnapshotFile(undefined);
  }, [id, publication]);
  const [reading, setReading] = useViewState(`artifact-reading:${id}`, () => ({ sources: false, references: false, history: false, process: false }));
  const disclosure = (key: keyof typeof reading) => (open: boolean) => setReading((previous) => previous[key] === open ? previous : { ...previous, [key]: open });
  const workspaceNames = useWorkspaceNames();
  // In a project's canvas the side column sits in the canvas's own panel (§131 addendum); the text reads on its own.
  const hosted = useAsideHosted();
  const item = loaded.value;
  const snapshot = item?.snapshot;
  const isMarkdown = !item?.format || item.format === "markdown";
  const mdHeadings = useMemo(
    () => (item?.text && isMarkdown ? extractHeadings(documentBody(item.text, item.title)) : []),
    [item?.text, item?.title, isMarkdown],
  );
  const recordedWorkRefs = useMemo(
    () => new Set((item?.evidence_items ?? []).filter((entry) => !entry.missing).map((entry) => entry.handle)),
    [item?.evidence_items],
  );
  if (!item) return <Page title={common.pages.artifact}><ErrorNote error={loaded.error} />{loaded.error ? <button className="button secondary small" disabled={loaded.loading} onClick={loaded.reload}>{copy.retry}</button> : <div className="row faint" role="status"><Spinner /> {copy.reading}</div>}</Page>;

  const badge = kindBadgeOf(item.body ?? `${item.title}.md`, item.format);
  const kept = typeof item.source.entry === "number" && item.source.saved && !item.attachments.length && item.from;
  const remove = async () => {
    try {
      await request("POST", `/api/conversations/${item.from!.conversation}/saved`, { entry: item.source.entry, keep: false });
      go({ page: "artifacts", params: {} });
    } catch (failure) {
      setError(failure);
    }
  };
  const located = locate(item);
  const namedEvidence = item.evidence_items.filter((entry) => !entry.missing && entry.target);
  const originalEvidence = item.evidence_items.filter((entry) => !entry.missing && !entry.target && isOriginalEvidenceRef(entry.handle));
  const missingEvidence = item.evidence_items.filter((entry) => entry.missing);
  const otherReferences = item.evidence_items.filter((entry) => !entry.missing && !entry.target && !originalEvidence.includes(entry));
  const rankings = item.attachments.filter((attachment) => attachment.kind === "comparison" && attachment.ranking);
  const sourceRows = [
    ...namedEvidence.map(({ handle, label, target }) => <li key={handle}><a className="link-button" title={handle} {...pageLink(sourceTarget(handle) ?? target!)}><Icon name="open" size={13} /> {target?.page === "dataset" && /^Dataset data-/.test(label) ? workspaceNames?.get(target.params.id!) ?? copy.dataSnapshot : label}</a></li>),
    ...originalEvidence.map(({ handle, label }, index) => <li key={handle}><button className="link-button" title={handle} onClick={() => setReference(handle)}><Icon name="open" size={13} /> {label !== handle ? label : parseWorkFileRef(handle) ? copy.workFile(parseWorkFileRef(handle)!.file + 1) : parseWorkResultRef(handle) ? copy.workOriginal(index + 1) : copy.recordedEvidence(index + 1)}</button></li>),
    ...missingEvidence.map(({ handle, label }) => <li key={handle}><span className="faint">{label !== handle ? label : handle}{copy.unavailable}</span></li>),
  ];

  // Only pure auto-generated Research Artifacts (§148) hoist their report into the compact top banner;
  // separately authored synthesis Artifacts keep the document first and place their attached report at the top of the side column.
  const leadingStudy = singleStudyAttachment(item);
  const leading = leadingStudy && !leadingStudy.missing ? leadingStudy : undefined;
  const carried = leading ? item.attachments.filter((attachment) => attachment !== leading) : item.attachments;
  const attachmentsFirst = carried.some((attachment) => attachment.kind === "study");
  const hasOutline = isMarkdown && viewMode === "preview" && mdHeadings.length >= 3;
  const hasContext = carried.length > 0 || item.evidence_items.length > 0 || hasOutline;
  const asideKey: Extract<AsideKey, "Attachments" | "Sources" | "Outline"> = attachmentsFirst ? "Attachments" : item.evidence_items.length ? "Sources" : hasOutline ? "Outline" : "Attachments";
  const bodyUnavailable = snapshot ? !snapshot.body_available : false;
  const showSnapshotBanner = Boolean(snapshot && !snapshot.matches_current_body);
  const jump = (target: string) => {
    const element = document.getElementById(target);
    if (!element) return;
    element.focus({ preventScroll: true });
    element.scrollIntoView({ block: "start", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
  };
  const renderAttachment = (attachment: Attachment, index: number) => {
    if (
      attachment.kind === "file"
      && snapshot
      && !attachment.missing
      && !attachment.matches_current
      && typeof attachment.published_index === "number"
    ) {
      const fileUrl = `/api/outputs/${item.id}/publications/${snapshot.publication}/attachments/${attachment.published_index}`;
      return (
        <FileChip
          key={`${attachment.ref}-${index}`}
          path={attachment.id}
          title={attachment.title}
          onOpen={() => setSnapshotFile({ title: attachment.title, path: attachment.id, url: fileUrl })}
        />
      );
    }
    return <AttachmentChip key={`${attachment.ref}-${index}`} item={attachment} output={item.id} compact />;
  };
  const attachmentsCard = carried.length ? (
    <Card title={leading ? copy.carriesElse : copy.carries} className="artifact-attachments">
      <ChipRow>{carried.map((attachment, index) => renderAttachment(attachment, index))}</ChipRow>
    </Card>
  ) : null;
  const outlineCard = hasOutline ? <Card><MarkdownOutline headings={mdHeadings} /></Card> : null;
  return (
    <Page
      title={item.title}
      subtitle={
        <span className="output-subtitle">
          <OutputLabels item={item} />
          {snapshot ? (
            <span className="badge" title={snapshot.matches_current_body ? copy.immutable : copy.locked}>
              {snapshot.matches_current_body ? copy.published(when(snapshot.at, true)) : copy.snapshot(when(snapshot.at, true))}
            </span>
          ) : null}
          <OutputSource item={item} showWhen={!snapshot} />
          <UsedIn projects={item.projects} names={names} />
          {!snapshot && item.versions > 1 ? <span className="faint">{copy.version(item.versions)}</span> : null}
        </span>
      }
      actions={
        <div className="row wrap output-actions">
          {located ? (
            <a className="button secondary small" title={copy.locateHint} {...pageLink(located)}>
              <Icon name="chat" size={13} /> {copy.locate}
            </a>
          ) : null}
          <LibraryCopy source={{ output: item.id }} />
          {item.body && item.format && item.format !== "markdown"
            ? <FileDownload path={item.body} text={item.text} />
            : !bodyUnavailable ? <ExportMenu build={(options) => outputDocument(item, options)} /> : null}
          <PinButton id={item.id} pinned={item.pinned} onChange={(pinned) => {
            patchQuery(get<OutputPage>(apiUrl), (current) => ({ ...current, pinned }));
            loaded.reload();
          }} small />
          {kept && item.state === "current" && !snapshot ? (
            <button className="button quiet small" onClick={() => void remove()}>
              {copy.remove}
            </button>
          ) : null}
        </div>
      }
    >
      <ErrorNote error={error} />
      {loaded.error ? <div className="artifact-read-feedback"><span>{copy.lastArtifact}</span><ErrorNote error={loaded.error} /><button className="button secondary small" disabled={loaded.loading} onClick={loaded.reload}>{copy.retry}</button></div> : null}
      {showSnapshotBanner ? (
        <div className="notice-bar snapshot-banner" role="status">
          <span>
            {snapshot!.current
              ? copy.viewingCurrent(when(snapshot!.at, true))
              : copy.viewingHistorical(when(snapshot!.at, true))}
          </span>
          <a className="button secondary small" {...pageLink({ page: "artifact", params: { id: item.id } })}>
            {copy.viewLatest} <Icon name="open" size={12} />
          </a>
        </div>
      ) : null}
      {item.state !== "current" ? <div className="notice-bar">{KEPT[item.state][1]}</div> : null}
      {item.source.conversation_removed ? <div className="notice-bar">{copy.conversationDeleted}</div> : null}
      <div className={`artifact-reading${hasContext && !hosted ? "" : " without-context"}`}>
      <div className="artifact-primary">
      {leading ? <ResearchReportBanner studyId={leading.id} /> : null}
      <Card className="artifact-paper">
        <div className="artifact-reading-tools" id={`artifact-text-${item.id}`} tabIndex={-1}>
          <div className="row" style={{ gap: 8 }}>
            <span className={`viewer-kind-badge viewer-kind-${badge.kind}`}>{badge.label}</span>
            {isMarkdown && item.text && !bodyUnavailable ? (
              <div className="viewer-seg" role="tablist" aria-label={copy.documentView}>
                {(["preview", "source"] as const).map((mode, idx, list) => (
                  <button
                    key={mode}
                    type="button"
                    role="tab"
                    aria-selected={viewMode === mode}
                    tabIndex={viewMode === mode ? 0 : -1}
                    onClick={() => setViewMode(mode)}
                    onKeyDown={(e) => {
                      const next = e.key === "ArrowRight" ? (idx + 1) % list.length
                        : e.key === "ArrowLeft" ? (idx - 1 + list.length) % list.length
                          : e.key === "Home" ? 0
                            : e.key === "End" ? list.length - 1 : -1;
                      if (next < 0) return;
                      e.preventDefault();
                      setViewMode(list[next]!);
                      e.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
                    }}
                  >
                    {mode === "preview" ? copy.preview : copy.source}
                  </button>
                ))}
              </div>
            ) : (
              <span className="artifact-text-label">{item.format === "csv" ? copy.csv : item.format === "json" ? copy.json : item.format === "python" ? copy.python : item.format === "text" ? copy.text : copy.document}</span>
            )}
          </div>
          {hasContext && !hosted ? <button className="link-button artifact-context-jump" onClick={() => jump(`artifact-context-${item.id}`)}>{copy.outlineSources} <Icon name="chevron" size={12} /></button> : null}
          {item.text && !bodyUnavailable ? (
            <div className="row wrap">
              <CopyText text={item.text} label={snapshot ? copy.copySnapshot : copy.copyArtifact} />
              {item.format !== "json" && item.format !== "python" ? <ReadAloud id={`artifact-${item.id}@${snapshot?.publication ?? item.versions}`} text={item.text} format={item.format} /> : null}
            </div>
          ) : null}
        </div>
        <Selected process={item.process} />
        {bodyUnavailable ? (
          <p className="faint">{copy.textUnavailable}</p>
        ) : item.text ? (
          !isMarkdown ? (
            <FileContent path={item.body ?? `${item.title}.${item.format}`} format={item.format} text={item.text} source={false} showSource />
          ) : viewMode === "source" ? (
            <FileContent path={item.body ?? `${item.title}.md`} format="text" text={item.text} showSource={false} compactBar />
          ) : (
            <AskAbout title={item.title} target={{ page: "artifact", params: { id: item.id, ...(snapshot ? { publication: snapshot.publication } : {}) } }}>
              <MarkdownDocument text={item.text} pageTitle={item.title} source={false} showSource={false} output={item.id} {...(snapshot ? { publication: snapshot.publication } : {})} workRefs={recordedWorkRefs} />
            </AskAbout>
          )
        ) : <div className="faint">{item.summary || copy.noText}</div>}
      </Card>
      {rankings.map((attachment) => <Card key={attachment.ref} id={`ranking-${attachment.id}`} title={attachment.title}><RankingTable value={attachment.ranking!} /></Card>)}
      {item.process ? (
        <Card title={copy.howReached}>
          <details className="checkpoints" open={reading.process} onToggle={(event) => disclosure("process")(event.currentTarget.open)}>
            <summary>{processSummary(item.process)}</summary>
            <ProcessRail process={item.process} scope={item.id} source={item.source} />
          </details>
        </Card>
      ) : null}
      {item.publications?.length ? <Card title={copy.publications}><ol className="version-list">
        {item.publications.map((version, index) => {
          const viewing = snapshot?.publication === version.publication;
          const isLatest = version.publication === item.publication || index === 0;
          return (
            <li key={version.publication}>
              {viewing
                ? <span>{when(version.at)}</span>
                : <a className="link-button" {...pageLink({ page: "artifact", params: { id: item.id, publication: version.publication } })}>{when(version.at)}</a>}
              {isLatest ? <span className="badge" style={{ marginLeft: 8 }}>{copy.latest}</span> : null}
              {viewing ? <span className="badge good" style={{ marginLeft: 6 }}>{copy.viewing}</span> : null}
            </li>
          );
        })}
      </ol></Card> : null}
      {item.body_versions.length > 1 ? (
        <Card title={copy.bodyVersions}>
          <Details title={copy.savedVersions(item.body_versions.length)} open={reading.history} onOpenChange={disclosure("history")}>
          <ol className="version-list">
            {item.body_versions.map((version, index) => (
              <li key={`${version.at}-${index}`}>
                <span>{VERSION_BY[version.tool ?? ""] ?? (version.by === "agent" ? copy.changedByAgent : copy.restoredOnUndo)}</span>
                <span className="faint"> · {when(version.at)}</span>
                {index === 0 ? <span className="badge">{copy.current}</span> : version.sha ? <EarlierVersion output={item.id} sha={version.sha} path={item.body} format={item.format} /> : null}
              </li>
            ))}
          </ol>
          </Details>
        </Card>
      ) : null}
      </div>
      {hasContext ? <ReaderAside asideKey={asideKey} label={{ Attachments: copy.attachments, Sources: copy.sources, Outline: copy.outline }[asideKey]}><aside className="artifact-context" aria-label={copy.context} id={`artifact-context-${item.id}`} tabIndex={-1}>
        {hosted ? null : <button className="link-button artifact-context-jump artifact-text-return" onClick={() => jump(`artifact-text-${item.id}`)}><Icon name="arrow" size={12} /> {copy.backToDocument}</button>}
        {attachmentsFirst ? <>{attachmentsCard}{outlineCard}</> : <>{outlineCard}{attachmentsCard}</>}
        {item.evidence_items.length ? <Card title={copy.sourcesEvidence}>
          <ul className="evidence-list">{sourceRows.slice(0, 5)}</ul>
          {sourceRows.length > 5 ? <Details title={copy.moreSources(sourceRows.length - 5)} open={reading.sources} onOpenChange={disclosure("sources")}><ul className="evidence-list">{sourceRows.slice(5)}</ul></Details> : null}
          {otherReferences.length ? <Details title={copy.otherReferences(otherReferences.length)} open={reading.references} onOpenChange={disclosure("references")}><ul className="evidence-list">{otherReferences.map(({ handle, label }) => <li key={handle}><span className="faint">{label && label !== handle ? label : handle.replace(/^work:/, copy.workRecord)}</span></li>)}</ul></Details> : null}
        </Card> : null}
      </aside></ReaderAside> : null}
      </div>
      {reference ? <Evidence key={reference} reference={reference} output={item.id} {...(snapshot ? { publication: snapshot.publication } : {})} workRefs={recordedWorkRefs} onClose={() => setReference(undefined)} /> : null}
      {snapshotFile ? <PublishedFileModal key={snapshotFile.url} file={snapshotFile} onClose={() => setSnapshotFile(undefined)} /> : null}
    </Page>
  );
}
