// A project's contents in the sidebar, the same as its page's Contents (maintainer 2026-10-30): its folders with everything
// placed in them, conversations, reports, Artifacts, materials and files alike, then what sits at its root. Read from the
// project's tree read (§193.9 P1), so the two can never disagree, and read again after any change here (a new
// conversation, a move to a folder). Every row opens in the project's reading canvas beside its Contents; the row open
// there is marked here too, so its own actions are at hand: the same menus as the Contents, dragging to a folder, and
// Undo for each change (§194).
import { type CSSProperties, type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { CHANGED, type ConversationSummary, domainAffectedBy, get, request } from "../api.ts";
import { navigate, pageLink } from "../router.ts";
import { urlOf } from "../../../src/shared/pages.ts";
import { failed } from "./changes.ts";
import { Icon } from "./icons.tsx";
import { Spinner, useLoad } from "./kit.tsx";
import { type Placing, TitleEditor } from "./ConversationMenu.tsx";
import { type FolderActions, FolderMenu, MemberMenu } from "./MemberMenu.tsx";
import { DropTarget, draggable, dropText, useDragged } from "./memberDrag.ts";
import { openRowMenu } from "./ProjectMenu.tsx";
import type { Project } from "./projects.tsx";
import { objectKey, type MemberKind } from "../../../src/shared/project-tree.ts";
import { childrenOf, countOf, mergeFrozen, ownTarget, PAGE, pathTo, REVEAL_PAGES, targetOf, type TreeItem, type TreeRead } from "../pages/projectTree.ts";
import { createFolder, createNote, deleteFolder, renameFolder } from "../pages/projectOps.ts";
import { NEW_CONVERSATION } from "../pages/readingAddress.ts";
import { ui } from "../i18n/ui.ts";

const copy = ui.projectRows;
const ICON: Record<MemberKind, string> = { conversation: "chat", resource: "book", study: "chart", output: "flask", file: "file", strategy: "layers" };
/** The root's kinds in the order the page's Contents lists them. */
const ROOT_ORDER: readonly MemberKind[] = ["conversation", "resource", "study", "output", "file", "strategy"];
const PLURAL: Record<MemberKind, string> = copy.plural;
const KIND: Record<MemberKind, string> = copy.kind;
/** How often an open project's contents are read again while the page is shown (this project only). */
const REFRESH_MS = 15_000;

type Rows = { items: TreeItem[]; next: string | null; loading?: boolean; error?: unknown };
/** A name typed in place: a folder made inside `parent`, a folder renamed, or a note made in `folder`. */
type Naming = { kind: "folder"; parent: string } | { kind: "rename"; path: string } | { kind: "note"; folder: string };

const treeUrl = (project: string, params: Record<string, string | number | undefined>) => {
  const query = new URLSearchParams(Object.entries(params).flatMap(([key, value]) => (value === undefined || value === "" ? [] : [[key, String(value)]])));
  return `/api/projects/${project}/tree${query.size ? `?${query}` : ""}`;
};

export function ProjectRows({ project, current, conversations, conversationMenu, renaming, onRenamed }: {
  project: string;
  /** The object shown now, as the tree read's `objectKey` names it. */
  current?: string;
  /** The conversations as the sidebar knows them, for a conversation row's unread mark and its menu. */
  conversations: ReadonlyMap<string, ConversationSummary>;
  conversationMenu(conversation: ConversationSummary, placing: Placing): ReactNode;
  /** A conversation being renamed in place. */
  renaming?: string;
  onRenamed(): void;
}) {
  const [revision, setRevision] = useState(0);
  const top = useLoad(get<TreeRead>(treeUrl(project, {})), [project, revision]);
  const placed = useLoad(get<Project>(`/api/projects/${project}`), [project, revision]);
  const folders = top.value?.folders ?? [];
  // Rows read so far, by folder ("" is the root), kept in a ref each read updates at once so paging continues.
  const rowsRef = useRef<Record<string, Rows>>({});
  const [, setRows] = useState<Record<string, Rows>>({});
  const put = (folder: string, value: Rows) => { rowsRef.current = { ...rowsRef.current, [folder]: value }; setRows(rowsRef.current); };
  // Folders start open, as on the page's Contents; the viewer may close one.
  const [closed, setClosed] = useState<Set<string>>(new Set());
  useEffect(() => {
    const changed = (event?: Event) => {
      const domain = (event as CustomEvent<{ domain?: string }> | undefined)?.detail?.domain;
      if (domain && !domainAffectedBy("/api/projects", domain)) return;
      setRevision((value) => value + 1);
    };
    window.addEventListener(CHANGED, changed);
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") changed(); }, REFRESH_MS);
    return () => { window.removeEventListener(CHANGED, changed); window.clearInterval(timer); };
  }, []);
  const load = async (folder: string, more = false): Promise<Rows | undefined> => {
    const known = rowsRef.current[folder];
    if (known?.loading) return known;
    put(folder, { items: known?.items ?? [], next: known?.next ?? null, loading: true });
    try {
      const page = more && known?.next
        ? await request<TreeRead>("GET", treeUrl(project, { folder: folder || undefined, cursor: known.next }))
        : await request<TreeRead>("GET", treeUrl(project, { folder: folder || undefined, limit: Math.min(200, Math.max(PAGE, known?.items.length ?? 0)) }));
      const before = known?.items ?? [];
      const items = more ? [...before, ...page.items.filter((item) => !before.some((row) => row.objectKey === item.objectKey))] : mergeFrozen(before, page.items);
      const value = { items, next: page.next };
      put(folder, value);
      return value;
    } catch (error) {
      put(folder, { items: known?.items ?? [], next: known?.next ?? null, error });
      return undefined;
    }
  };
  // The root's first page comes with the counts; open folders read their own rows, and read them again on each refresh.
  useEffect(() => {
    const value = top.value;
    if (!value) return;
    const known = rowsRef.current[""];
    put("", { items: mergeFrozen(known?.items ?? [], value.items), next: known && known.items.length > value.items.length ? known.next : value.next });
    for (const folder of value.folders) if (!closed.has(folder.path)) void load(folder.path);
    // Folders that no longer exist are forgotten.
    for (const folder of Object.keys(rowsRef.current)) if (folder && !value.folders.some((item) => item.path === folder)) { const { [folder]: _gone, ...rest } = rowsRef.current; rowsRef.current = rest; }
  }, [top.value]);
  // The item open now: its folders open, and its folder pages forward until its row shows.
  const home = current ? placed.value?.placements.find((item) => objectKey(item.kind as MemberKind, item.ref) === current)?.folder ?? (placed.value ? "" : undefined) : undefined;
  useEffect(() => {
    if (home === undefined || !current) return;
    if (pathTo(home).some((path) => closed.has(path))) setClosed((previous) => new Set([...previous].filter((path) => !pathTo(home).includes(path))));
    let stopped = false;
    void (async () => {
      let loaded = rowsRef.current[home]?.loading ? undefined : rowsRef.current[home];
      for (let page = 0; page < REVEAL_PAGES && !stopped; page += 1) {
        loaded = loaded ?? (await load(home));
        if (!loaded || loaded.items.some((item) => item.objectKey === current) || !loaded.next) break;
        loaded = await load(home, true);
      }
    })();
    return () => { stopped = true; };
  }, [current, home]);
  const dragging = useDragged();
  const [naming, setNaming] = useState<Naming>();
  const folderPaths = folders.map((item) => item.path);
  const arrangement = placed.value ? { folders: placed.value.folders, placements: placed.value.placements } : undefined;
  const name = async (text: string) => {
    const value = text.trim();
    const editing = naming;
    setNaming(undefined);
    if (!value || !editing) return;
    try {
      if (editing.kind === "folder") await createFolder(project, editing.parent ? `${editing.parent}/${value}` : value);
      else if (editing.kind === "rename") {
        const to = editing.path.includes("/") ? `${editing.path.slice(0, editing.path.lastIndexOf("/"))}/${value}` : value;
        if (to !== editing.path) await renameFolder(project, editing.path, to);
      } else if (placed.value) {
        const path = await createNote(placed.value, value, editing.folder || null);
        navigate({ page: "project", params: { id: project, read: urlOf({ page: "note", params: { path } }) } });
      }
    } catch (failure) {
      failed(copy.couldNotDoThat, failure);
    }
  };
  const folderActions: FolderActions = {
    onNewConversation: (folder) => navigate({ page: "project", params: { id: project, read: NEW_CONVERSATION, folder } }),
    onNewNote: (folder) => setNaming({ kind: "note", folder }),
    onNewFolder: (parent) => setNaming({ kind: "folder", parent }),
    onRename: (path) => setNaming({ kind: "rename", path }),
    onDelete: (path) => { if (arrangement) void deleteFolder(project, path, arrangement).catch((failure) => failed(copy.couldNotDeleteFolder, failure)); },
  };
  const nameField = (depth: number, label: string, initial = "") => (
    <form key={`naming:${label}`} className="nav-row nav-member nav-naming" style={{ "--depth": depth } as CSSProperties} onSubmit={(event: FormEvent<HTMLFormElement>) => { event.preventDefault(); void name(new FormData(event.currentTarget).get("name") as string); }}>
      <input className="input title-editor" name="name" autoFocus defaultValue={initial} maxLength={80} aria-label={label} placeholder={label} onBlur={(event) => void name(event.currentTarget.value)} onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); setNaming(undefined); } }} />
    </form>
  );
  const toggle = (path: string) => setClosed((previous) => { const next = new Set(previous); if (next.has(path)) { next.delete(path); void load(path); } else next.add(path); return next; });

  const row = (item: TreeItem, depth: number) => {
    const selected = item.objectKey === current;
    const conversation = item.kind === "conversation" ? conversations.get(item.ref) : undefined;
    const archived = item.kind === "conversation" && item.facts?.archived === true;
    const title = conversation?.title ?? item.title ?? copy.unreadable;
    const folder = item.folder ?? null;
    if (conversation && renaming === conversation.id) return <div key={item.objectKey} className="nav-row nav-member" style={{ "--depth": depth } as CSSProperties}><TitleEditor conversation={conversation} onDone={onRenamed} /></div>;
    const placed = { kind: item.kind, ref: item.ref, title };
    return (
      <div key={item.objectKey} className={`nav-row nav-member${selected ? " active" : ""}${archived ? " archived" : ""}`} style={{ "--depth": depth } as CSSProperties} data-member={`${item.kind}:${item.ref}`} data-dragging={(dragging?.kind === item.kind && dragging.ref === item.ref) || undefined} onContextMenu={openRowMenu} {...draggable({ ...placed, project, folder })}>
        <a className="nav-item nav-conversation" draggable={false} aria-current={selected ? "page" : undefined} title={(archived ? copy.rowTitleArchived : copy.rowTitle)(KIND[item.kind], title)} {...pageLink(targetOf(item, project))}>
          <Icon name={archived ? "archive" : ICON[item.kind]} size={14} />
          <span className="nav-title">{title}</span>
          {conversation?.unread && !selected ? <span className="nav-unread" title={copy.unreadHint} aria-label={copy.unread} /> : null}
        </a>
        {conversation
          ? conversationMenu(conversation, { project, folders: folderPaths, folder })
          : <MemberMenu project={project} folders={folderPaths} member={placed} facts={{ folder, target: ownTarget(item), by: item.facts?.by === "agent" || item.facts?.by === "user" ? item.facts.by : undefined }} />}
      </div>
    );
  };
  const list = (folder: string, total: number, depth: number) => {
    const loaded = rowsRef.current[folder];
    if (!loaded) return total ? <div className="nav-member-note" style={{ "--depth": depth } as CSSProperties}><Spinner /> {copy.reading}</div> : null;
    const left = Math.max(0, total - loaded.items.length);
    // At the root, hide unplaced intermediate agent working files (they live inside their Tasks); keep user notes & explicitly placed items.
    const visibleItems = folder
      ? loaded.items
      : loaded.items.filter((item) => !(item.kind === "file" && item.facts?.by === "agent"));
    // At the root, members sit under their kind, in the order the page's Contents uses; inside a folder, newest first.
    const rows = folder ? visibleItems.map((item) => row(item, depth)) : ROOT_ORDER.flatMap((kind) => {
      const ofKind = visibleItems.filter((item) => item.kind === kind);
      return ofKind.length ? [<div key={`kind:${kind}`} className="nav-member-kind" style={{ "--depth": depth } as CSSProperties}>{PLURAL[kind]}</div>, ...ofKind.map((item) => row(item, depth))] : [];
    });
    return <>
      {rows}
      {loaded.error ? <button type="button" className="nav-item nav-history nav-member-note" style={{ "--depth": depth } as CSSProperties} onClick={() => void load(folder)}>{copy.readFailed}</button> : null}
      {loaded.next ? <button type="button" className="nav-item nav-history nav-member-note" style={{ "--depth": depth } as CSSProperties} disabled={loaded.loading} onClick={() => void load(folder, true)}>{copy.showMore(Math.min(PAGE, left), left)}</button> : null}
    </>;
  };
  const folder = (path: string, depth: number): ReactNode => {
    const open = !closed.has(path);
    const own = countOf(folders.find((item) => item.path === path)?.counts);
    const inside = childrenOf(folders, path);
    if (naming?.kind === "rename" && naming.path === path) return <div key={path} className="nav-folder">{nameField(depth, ui.rowMenu.newNameFor(path.split("/").at(-1)!), path.split("/").at(-1))}</div>;
    return (
      <DropTarget key={path} project={project} at={path} zone="sidebar">{(target, label) => (
        <div className="nav-folder" {...target}>
          <div className="nav-row nav-folder-row" style={{ "--depth": depth } as CSSProperties} onContextMenu={openRowMenu}>
            <button type="button" className="nav-item nav-conversation" aria-expanded={open} title={open ? copy.closeFolder(path) : copy.openFolder(path)} onClick={() => toggle(path)}>
              <Icon name="chevron" size={11} />
              <Icon name="folder" size={14} />
              <span className="nav-title">{path.split("/").at(-1)}</span>
              {label ? <span className="drop-label" data-same={label === "Already here" || undefined}>{dropText(label)}</span> : <span className="nav-folder-count" title={copy.folderItems(own)}>{own}</span>}
            </button>
            <FolderMenu path={path} actions={folderActions} />
          </div>
          {open ? <>
            {naming?.kind === "folder" && naming.parent === path ? nameField(depth + 1, copy.newFolderName) : null}
            {naming?.kind === "note" && naming.folder === path ? nameField(depth + 1, copy.newNoteName) : null}
            {inside.map((child) => folder(child.path, depth + 1))}
            {list(path, own, depth + 1)}
            {!own && !inside.length ? <div className="nav-member-note" style={{ "--depth": depth + 1 } as CSSProperties}>{copy.empty}</div> : null}
          </> : null}
        </div>
      )}</DropTarget>
    );
  };
  if (!top.value) return <div className="nav-member-note" style={{ "--depth": 1 } as CSSProperties}>{top.error ? copy.contentsFailed : <><Spinner /> {copy.readingContents}</>}</div>;
  const rootTotal = countOf(top.value.root);
  return (
    <div className="nav-members">
      {childrenOf(folders, "").map((child) => folder(child.path, 1))}
      {list("", rootTotal, 1)}
      {!folders.length && !rootTotal ? <div className="nav-member-note" style={{ "--depth": 1 } as CSSProperties}>{copy.nothingYet}</div> : null}
    </div>
  );
}
