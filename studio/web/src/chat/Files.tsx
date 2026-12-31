// A conversation's files (platform design §46.4, from Manus's "Files in this task"): everything made in it (its outputs,
// what they carry, and files its agent wrote and did not submit, marked "Not submitted", §58.5) and everything the user
// brought into it (their uploads), newest first, each marked "From you" or with the agent's name, each with Open and
// Locate in conversation. A document opens in the side reader, beside the conversation, with its version, Export and
// Locate.

import { type KeyboardEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { pageLink, taskLink, useNavigator } from "../router.ts";
import { FileContent } from "../assets/FileContent.tsx";
import { TYPE } from "../ui/chips.tsx";
import { ExportMenu, FileDownload } from "../ui/Export.tsx";
import { formatOf } from "../../../src/shared/formats.ts";
import { Icon } from "../ui/icons.tsx";
import { get, type Unit } from "../api.ts";
import { ErrorNote, Segmented, Spinner, useLoad, when } from "../ui/kit.tsx";
import type { Attachment, ConversationOutput } from "../ui/outputs.tsx";
import { useViewState } from "../ui/viewState.ts";
import { useWorkspaceNames } from "./Work.tsx";
import { useNoteFile } from "../ui/noteFile.ts";
import { singleStudyAttachment, type TaskRecord } from "./taskModel.ts";
import "./reader.css";
import { work } from "../i18n/work.ts";
import { common } from "../i18n/common.ts";

/** What the side of a conversation shows: its Files panel, or one document in the reader. */
export type SideView = { files?: boolean; reader?: string };

export function useConversationSide(id: string | undefined) {
  return useViewState<SideView>(`conversation-side:${id ?? "new"}`, () => ({}));
}

function useDrawerFocus(scope: string) {
  const drawer = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const opener = document.activeElement;
    const workspace = drawer.current?.closest(".main, .panel");
    drawer.current?.querySelector<HTMLButtonElement>(".chat-drawer-head button")?.focus({ preventScroll: true });
    const stage = drawer.current?.parentElement;
    const transcript = stage?.querySelector<HTMLElement>(":scope > .chat-scroll");
    const wasInert = transcript?.inert ?? false;
    // A local overlay must not leave covered transcript controls in the tab order. The composer stays outside it.
    const cover = () => { if (transcript && drawer.current) transcript.inert = wasInert || getComputedStyle(drawer.current).position === "absolute"; };
    const observer = new ResizeObserver(cover);
    if (stage) observer.observe(stage);
    if (drawer.current) observer.observe(drawer.current);
    cover();
    return () => {
      observer.disconnect();
      if (transcript) transcript.inert = wasInert;
      if (opener instanceof HTMLElement && opener.isConnected && opener !== document.body) opener.focus({ preventScroll: true });
      else (workspace?.querySelector<HTMLButtonElement>(".files-button") ?? workspace?.querySelector<HTMLButtonElement>(".chat-header button"))?.focus({ preventScroll: true });
    };
  }, [scope]);
  return drawer;
}

function closeOnEscape(event: KeyboardEvent<HTMLElement>, close: () => void) {
  if (event.key !== "Escape" || event.defaultPrevented || (event.target as HTMLElement).closest("dialog[open]")) return;
  event.preventDefault();
  event.stopPropagation();
  close();
}

/** The Files button of a conversation's title bar. */
export function FilesButton({ conversation }: { conversation: string }) {
  const [side, setSide] = useConversationSide(conversation);
  return (
    <button className={`button quiet small files-button${side.files ? " pressed" : ""}`} aria-pressed={Boolean(side.files)} title={work.files.buttonHint} onClick={() => setSide((current) => ({ files: !current.files }))}>
      <Icon name="folder" size={14} /> {work.files.button}
    </button>
  );
}

/** An upload the user brought into the conversation: the message it came with. */
export type Upload = { resource: string; entry: number; at?: number };

type Row = { key: string; title: string; type: string; by: string; mine: boolean; at: number; open(): void; locate: number | null; parent?: string };

const homeOf = (item: Attachment, openFile: (path: string) => void, output: string, go: ReturnType<typeof useNavigator>) => () => {
  if (item.kind === "file") openFile(item.id);
  else if (item.kind === "study") go({ page: "study", params: { id: item.id } });
  else if (item.kind === "factor" && item.id.startsWith("factor-")) go({ page: "factor", params: { id: item.id } });
  else if (item.kind === "dataset" || item.kind === "factor") go({ page: "dataset", params: { id: item.id } });
  else if (item.kind === "strategy") go({ page: "strategy", params: { id: item.id } });
  else go({ page: "artifact", params: { id: output } });
};

export function FilesPanel({ conversation, outputs, uploads, tasks = [], units = [], reading, onOpenFile, onLocate, onClose }: { conversation: string; outputs: ConversationOutput[]; uploads: Upload[]; tasks?: readonly TaskRecord[]; units?: readonly Unit[]; reading: { loading: boolean; error?: unknown; known: boolean; retry(): void }; onOpenFile(path: string): void; onLocate(entry: number): void; onClose(): void }) {
  const go = useNavigator();
  const drawer = useDrawerFocus(conversation);
  const [shown, setShown] = useViewState<"all" | "made" | "yours">(`conversation-files:${conversation}`, () => "all");
  const names = useWorkspaceNames();
  // What its agent wrote, read again whenever its outputs change: a file nobody submitted stays findable here.
  const written = useLoad(get<{ files: { path: string; modified: number; submitted: boolean }[] }>(`/api/conversations/${conversation}/files`), [conversation, outputs.map((output) => `${output.id}@${output.updated}`).join()]);
  const rows = useMemo(() => {
    const taskById = new Map(tasks.map((t) => [t.id, t]));
    const unitByName = new Map(units.map((u) => [u.name, u]));
    const taskTagOf = (output: ConversationOutput): string => {
      const srcUnit = typeof output.source.unit === "string" ? unitByName.get(output.source.unit) : undefined;
      const planId = typeof output.source.plan === "string" ? output.source.plan : srcUnit?.plan;
      const task = planId ? taskById.get(planId) : undefined;
      if (!task) return output.agent ?? work.who.researchAssistant;
      const stepId = typeof output.source.step === "string" ? output.source.step : srcUnit?.step;
      const kept = task.steps.filter((s) => s.status !== "dropped");
      const stepIdx = stepId ? kept.findIndex((s) => s.id === stepId) : -1;
      return [task.goal, stepIdx >= 0 ? work.stepNumber(stepIdx + 1) : ""].filter(Boolean).join(" · ");
    };
    // Build newest-first and deduplicate by canonical study id / file path / basename so the same report or document
    // never appears twice (e.g. both attached to a synthesis output and standalone from its producing step).
    const sortedOutputs = [...outputs].sort((a, b) => b.updated - a.updated);
    const seenStudies = new Set<string>();
    const seenFilePaths = new Set<string>();
    const seenFileNames = new Set<string>();
    const madeGroups: Row[][] = [];
    for (const output of sortedOutputs) {
      const by = taskTagOf(output);
      const leadingStudy = singleStudyAttachment(output);
      if (leadingStudy) {
        if (seenStudies.has(leadingStudy.id)) continue;
        seenStudies.add(leadingStudy.id);
        const rest = output.attachments.filter((item) => item !== leadingStudy);
        const children: Row[] = [];
        for (const item of rest) {
          if (item.kind === "study") {
            if (seenStudies.has(item.id)) continue;
            seenStudies.add(item.id);
          } else if (item.kind === "file") {
            const base = (item.title || item.id.split("/").at(-1) || "").toLowerCase();
            if (seenFilePaths.has(item.id) || (base && seenFileNames.has(base))) continue;
            seenFilePaths.add(item.id);
            if (base) seenFileNames.add(base);
          }
          children.push({ key: `${output.id}/${item.ref}`, title: item.title, type: TYPE[item.kind] ?? item.kind, by, mine: false, at: output.updated, open: homeOf(item, onOpenFile, output.id, go), locate: output.locate, parent: output.id });
        }
        madeGroups.push([
          { key: output.id, title: leadingStudy.title || output.title, type: TYPE.study!, by, mine: false, at: output.updated, open: () => go({ page: "study", params: { id: leadingStudy.id } }), locate: output.locate },
          ...children,
        ]);
        continue;
      }
      const children: Row[] = [];
      for (const item of output.attachments) {
        if (item.kind === "study") {
          if (seenStudies.has(item.id)) continue;
          seenStudies.add(item.id);
        } else if (item.kind === "file") {
          const base = (item.title || item.id.split("/").at(-1) || "").toLowerCase();
          if (seenFilePaths.has(item.id) || (base && seenFileNames.has(base))) continue;
          seenFilePaths.add(item.id);
          if (base) seenFileNames.add(base);
        }
        children.push({ key: `${output.id}/${item.ref}`, title: item.title, type: TYPE[item.kind] ?? item.kind, by, mine: false, at: output.updated, open: homeOf(item, onOpenFile, output.id, go), locate: output.locate, parent: output.id });
      }
      madeGroups.push([
        { key: output.id, title: output.title, type: work.files.output, by, mine: false, at: output.updated, open: () => go({ page: "artifact", params: { id: output.id } }), locate: output.locate },
        ...children,
      ]);
    }
    const unsubmitted: Row[] = (written.value?.files ?? [])
      .filter((file) => {
        if (file.submitted) return false;
        const base = (file.path.split("/").at(-1) ?? "").toLowerCase();
        return !seenFilePaths.has(file.path) && !(base && seenFileNames.has(base));
      })
      .map((file) => ({ key: `file/${file.path}`, title: file.path.split("/").at(-1)!, type: TYPE.file!, by: work.files.workingDraft, mine: false, at: file.modified / 1000, open: () => onOpenFile(file.path), locate: null }));
    const brought: Row[] = uploads.map((upload) => ({ key: `upload/${upload.resource}/${upload.entry}`, title: names?.get(upload.resource) ?? work.files.uploaded, type: work.files.source, by: work.files.broughtIn, mine: true, at: upload.at ?? 0, open: () => go({ page: "resource", params: { id: upload.resource } }), locate: upload.entry }));
    const groups = [...madeGroups, ...unsubmitted.map((row) => [row]), ...brought.map((row) => [row])];
    return groups.sort((a, b) => b[0]!.at - a[0]!.at).flat();
  }, [outputs, uploads, tasks, units, names, onOpenFile, written.value]);
  const visible = rows.filter((row) => shown === "all" || (shown === "made" ? !row.mine : row.mine));
  return (
    <aside className="chat-drawer" ref={drawer} aria-label={work.files.title} onKeyDown={(event) => closeOnEscape(event, onClose)}>
      <div className="chat-drawer-head">
        <span className="chat-drawer-title">{work.files.title}</span>
        <div className="row" style={{ gap: 6 }}>
          {tasks.length > 0 ? (
            <a className="link-button" style={{ fontSize: "0.75rem" }} {...taskLink({ kind: "conversation-tasks", conversation })} onClick={(e) => { taskLink({ kind: "conversation-tasks", conversation }).onClick(e); onClose(); }}>
              {work.files.allTasks}
            </a>
          ) : null}
          <button className="icon-button" title={common.actions.close} aria-label={work.files.close} onClick={onClose}>
            <Icon name="close" size={16} />
          </button>
        </div>
      </div>
      <Segmented<"all" | "made" | "yours"> label={work.files.which} value={shown} onChange={setShown} options={[{ value: "all", label: work.files.all }, { value: "made", label: work.files.made }, { value: "yours", label: work.files.broughtIn }]} />
      <ErrorNote error={reading.error} />
      {reading.error ? <div className="stack" style={{ padding: "8px 0" }}><span className="faint">{reading.known ? work.files.lastOutputs : work.files.outputsUnreadable}</span><button className="button secondary small" disabled={reading.loading} onClick={reading.retry}>{reading.loading ? common.actions.retrying : work.files.retryOutputs}</button></div> : null}
      {reading.loading && !reading.known ? <div className="row faint" role="status"><Spinner />{work.files.readingOutputs}</div> : null}
      {written.error ? <div className="stack files-read-error" role="status"><span>{written.value ? work.files.workingStale : work.files.workingUnreadable}</span><button className="button secondary small" disabled={written.loading} onClick={written.reload}>{written.loading ? common.actions.retrying : work.files.retryWorking}</button><ErrorNote error={written.error} /></div> : null}
      {written.loading && !written.value ? <div className="row faint" role="status"><Spinner />{work.files.readingWorking}</div> : null}
      {visible.length ? (
        <ul className="files-list">
          {visible.map((row) => (
            <li key={row.key} className={`files-row${row.parent ? " nested" : ""}`}>
              <button className="files-open" onClick={row.open} title={work.files.open(row.title)}>
                <span className="files-type">{row.type}</span>
                <span className="files-title">{row.title}</span>
                <span className="faint">
                  {row.by}
                  {row.at ? ` · ${when(row.at, true)}` : ""}
                </span>
              </button>
              {row.locate !== null ? (
                <button className="icon-button small" title={work.files.locate} aria-label={work.files.locateItem(row.title)} onClick={() => onLocate(row.locate!)}>
                  <Icon name="chat" size={13} />
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : !reading.error && !reading.loading && !written.error && !written.loading ? (
        <div className="faint" style={{ padding: "12px 0" }}>
          {shown === "yours" ? work.files.noneYours : shown === "made" ? work.files.noneMade : work.files.none}
        </div>
      ) : null}
    </aside>
  );
}

type ReaderProps = { path: string; conversation?: string; locateAt: number | null; onLocate(entry: number): void; onClose(): void; onBack?(): void };
type LoadedFile = NonNullable<ReturnType<typeof useNoteFile>["value"]>;
type ReaderPosition = { version?: string; top: number; left: number; block: number; fraction: number; inner?: { top: number; left: number }[] };
const READING_BLOCKS = ".prose > *, .table-viewport, pre";
const readerBlocks = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>(READING_BLOCKS)];

/** A reader has no history-body API. Its open copy stays intact until the user chooses the newly loaded copy. */
export function SideReader(props: ReaderProps) {
  return <DocumentReader key={`${props.conversation ?? "standalone"}:${props.path}`} {...props} />;
}

function DocumentReader({ path, conversation, locateAt, onLocate, onClose, onBack }: ReaderProps) {
  const scope = `conversation-reader:${conversation ?? "standalone"}:${path}`;
  const drawer = useDrawerFocus(scope);
  const file = useNoteFile(path);
  const [value, setValue] = useState<LoadedFile>();
  const [expanded, setExpanded] = useState(false);
  const locating = useRef<number | undefined>(undefined);
  const expandButton = useRef<HTMLButtonElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const update = useRef<HTMLDivElement>(null);
  const blocks = useRef<HTMLElement[]>([]);
  const innerScrollers = useRef<HTMLElement[]>([]);
  const [saved, setSaved] = useViewState<ReaderPosition | undefined>(scope, () => undefined);
  const position = useRef<ReaderPosition | undefined>(undefined);
  const version = value?.versions[0];
  const identity = version?.sha ?? undefined;
  useEffect(() => { if (!value && file.value) setValue(file.value); }, [file.value, value]);
  const changed = Boolean(value && file.value && (value.text !== file.value.text || version?.sha !== file.value.versions[0]?.sha || version?.at !== file.value.versions[0]?.at));
  const updateKind = changed && file.value && !file.error ? file.value.text === null ? "missing" : "available" : undefined;
  const title = /^\s*#{1,3}[ \t]+([^\r\n]+)/.exec(value?.text ?? "")?.[1]?.trim() || path.split("/").at(-1)!;
  const remember = (persist = true) => {
    const viewport = body.current, root = content.current;
    if (!viewport || !root || viewport.getBoundingClientRect().height <= 0) return;
    const frame = viewport.getBoundingClientRect(), line = frame.top + 8;
    const hit = document.elementFromPoint(frame.left + Math.min(frame.width / 2, 120), line)?.closest<HTMLElement>(READING_BLOCKS);
    const found = hit && root.contains(hit) ? blocks.current.indexOf(hit) : -1;
    const block = found >= 0 ? found : blocks.current.findIndex(node => { const rect = node.getBoundingClientRect(); return rect.height > 0 && rect.bottom > line; });
    const rect = blocks.current[block]?.getBoundingClientRect();
    const current = { version: identity, top: viewport.scrollTop, left: viewport.scrollLeft, block, fraction: rect ? Math.max(0, Math.min(1, (line - rect.top) / Math.max(1, rect.height))) : 0, inner: innerScrollers.current.map(element => ({ top: element.scrollTop, left: element.scrollLeft })) };
    position.current = current;
    // Only an exact saved body identity can restore a later reader mount. Unversioned text has no such promise.
    if (persist && identity) setSaved(current);
  };
  const restore = (reading: ReaderPosition | undefined) => {
    const viewport = body.current;
    if (!reading || !viewport || viewport.getBoundingClientRect().height <= 0) return;
    reading.inner?.forEach((place, index) => { const element = innerScrollers.current[index]; if (element) { element.scrollTop = place.top; element.scrollLeft = place.left; } });
    const block = blocks.current[reading.block];
    const rect = block?.getBoundingClientRect();
    viewport.scrollTop = rect && rect.height > 0 ? viewport.scrollTop + rect.top - viewport.getBoundingClientRect().top + rect.height * reading.fraction - 8 : reading.top;
    viewport.scrollLeft = reading.left;
  };
  useLayoutEffect(() => {
    if (!value) return;
    blocks.current = content.current ? readerBlocks(content.current) : [];
    innerScrollers.current = [...content.current?.querySelectorAll<HTMLElement>(".table-viewport, .prose-table-scroll, .code-block") ?? []];
    position.current = identity && saved?.version === identity ? saved : { version: identity, top: 0, left: 0, block: -1, fraction: 0 };
    restore(position.current);
    // A new accepted body has its own reading position; query refreshes never change this body behind the reader.
  }, [value]);
  const revealOriginal = (entry: number) => {
    if (drawer.current && getComputedStyle(drawer.current).position === "absolute") onClose();
    onLocate(entry);
  };
  useLayoutEffect(() => {
    restore(position.current);
    if (!expanded && locating.current !== undefined) {
      const entry = locating.current;
      locating.current = undefined;
      revealOriginal(entry);
    }
    // A notice above the content changes its offset without necessarily resizing either observed element.
  }, [expanded, updateKind]);
  useEffect(() => {
    const viewport = body.current, document = content.current;
    if (!value || !viewport || !document) return;
    let frame = 0;
    const scroll = () => {
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; remember(false); });
    };
    const observer = new ResizeObserver(() => restore(position.current));
    observer.observe(viewport); observer.observe(document);
    viewport.addEventListener("scroll", scroll, { passive: true, capture: true });
    return () => {
      cancelAnimationFrame(frame); observer.disconnect(); viewport.removeEventListener("scroll", scroll, true);
      if (identity && position.current?.version === identity) setSaved(position.current);
    };
  }, [value]);
  const toggleExpanded = () => { remember(); setExpanded(previous => !previous); expandButton.current?.focus({ preventScroll: true }); };
  const close = () => { remember(); onClose(); };
  const latest = () => {
    if (file.loading || file.error || !file.value) return;
    if (file.value.text !== value?.text) { position.current = undefined; setSaved(undefined); }
    else remember();
    setValue(file.value);
    body.current?.focus({ preventScroll: true });
  };
  return (
    <aside className={`chat-drawer chat-reader${expanded ? " reader-expanded" : ""}`} ref={drawer} aria-label={work.reader.reading(title)} onKeyDown={event => closeOnEscape(event, expanded ? toggleExpanded : close)}>
      <div className="chat-drawer-head">
        <span className="chat-drawer-title" title={title}>
          {title}
        </span>
        <button ref={expandButton} className="button quiet small reader-expand" aria-expanded={expanded} title={expanded ? work.reader.sideHint : work.reader.expandHint} onClick={toggleExpanded}><Icon name="panel" size={14} />{expanded ? work.reader.side : work.reader.expand}</button>
        <button className="icon-button" title={common.actions.close} aria-label={work.reader.close} onClick={close}>
          <Icon name="close" size={16} />
        </button>
      </div>
      <div className="row wrap reader-toolbar">
        {onBack ? <button className="button quiet small" onClick={() => { remember(); onBack(); }}><Icon name="folder" size={13} />{work.reader.back}</button> : null}
        {locateAt !== null ? (
          <button className="button quiet small" onClick={() => {
            remember();
            if (expanded) { locating.current = locateAt; setExpanded(false); }
            else revealOriginal(locateAt);
          }}>
            <Icon name="chat" size={13} /> {work.files.locate}
          </button>
        ) : null}
        {updateKind ? <button className="button secondary small" onClick={() => {
          if (body.current && update.current) body.current.scrollTop += update.current.getBoundingClientRect().top - body.current.getBoundingClientRect().top;
          update.current?.focus({ preventScroll: true });
        }}>{work.reader.update}</button> : null}
      </div>
      {file.error ? <div className="reader-read-error" role="status"><span>{value ? work.reader.checkFailed : work.reader.unreadable}</span><button className="button secondary small" disabled={file.loading} onClick={file.reload}>{file.loading ? common.actions.retrying : work.reader.retry}</button></div> : null}
      <div className="chat-drawer-body reader-body" ref={body} tabIndex={-1}>
        {file.loading && !value ? <div className="row faint" role="status"><Spinner />{work.reader.readingDocument}</div> : null}
        <details className="reader-details">
          <summary>{file.error ? work.reader.detailsError : work.reader.details}{file.loading && value ? <span className="faint" role="status">{work.reader.checkingUpdates}</span> : null}</summary>
          <div className="reader-meta"><span className="faint">{version ? work.reader.loadedVersion(when(version.at, true)) : value ? work.reader.loadedUnversioned : work.reader.detailsMissing}</span>{version?.sha ? <code title={version.sha}>{version.sha.slice(0, 10)}</code> : null}</div>
          {value?.versions.length ? <div className="faint reader-version-count">{work.reader.savedVersions(value.versions.length)}</div> : null}
          <div className="row wrap reader-file-actions">
            {value && value.text !== null ? (formatOf(path) !== "markdown" ? <FileDownload path={path} text={value.text} className="button quiet small" /> : <ExportMenu className="button quiet small" build={async () => ({ title, blocks: [{ markdown: value.text!.replace(/^#{1,3}\s+.+\n+/, "") }] })} />) : null}
            <a className="button quiet small" title={work.reader.openPageHint} {...pageLink({ page: "note", params: { path } })}><Icon name="open" size={13} />{work.reader.openPage}</a>
            <button className="button quiet small" disabled={file.loading} onClick={file.reload}>{file.loading ? work.reader.checking : work.reader.check}</button>
          </div>
          {file.error ? <ErrorNote error={file.error} /> : null}
        </details>
        {updateKind ? <div ref={update} className="reader-update" role="status" tabIndex={-1}><span>{updateKind === "missing" ? work.reader.missing : work.reader.newer}</span><button className="button secondary small" disabled={file.loading} onClick={latest}>{updateKind === "missing" ? work.reader.showCurrent : work.reader.readLatest}</button></div> : null}
        <div ref={content} className={`reader-content reader-content-${formatOf(path)}`}>
          {value?.text === null ? <div className="faint">{work.reader.gone}</div> : value?.text === "" ? <div className="faint">{work.reader.empty}</div> : value?.text ? <FileContent path={path} text={value.text} source={false} pageTitle={title} /> : null}
        </div>
      </div>
    </aside>
  );
}
