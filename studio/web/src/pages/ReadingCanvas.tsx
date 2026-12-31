// A project's reading canvas (platform design §131): its members open beside the contents in tabs, each in the reader
// of its own page. A preview tab gives way to the next preview; a kept tab stays until closed. Drafts, reading places and
// versions stay with each reader's own view state, so a tab closed and opened again comes back where it was.
import { type CSSProperties, type KeyboardEvent, type MouseEvent, type ReactNode, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { urlOf, type PageName, type PageTarget } from "../../../src/shared/pages.ts";
import { type ConversationSummary, request, titleFrom } from "../api.ts";
import { Conversation } from "../chat/Conversation.tsx";
import { ConversationTaskHeader } from "../chat/TaskPopovers.tsx";
import { ConversationViews } from "../chat/conversationViews.ts";
import { navigate, NavigatorScope } from "../router.ts";
import { deferredView } from "../ui/deferredView.tsx";
import { Icon } from "../ui/icons.tsx";
import { Boundary, Embedded, useConversations } from "../ui/kit.tsx";
import { ConversationControls } from "../chat/ConversationControls.tsx";
import { type AsideClaim, AsideHost } from "../ui/ReaderAside.tsx";
import { Seam } from "../ui/Seam.tsx";
import { artifactsModule, libraryModule, noteModule, reportModule } from "../ui/pageModules.ts";
import { usePageReadingPosition } from "../ui/usePageReadingPosition.ts";
import { useViewState } from "../ui/viewState.ts";
import { ASIDE, ASIDE_BESIDE_FROM, besideShare, PANE_MIN, setReadingLayout, useReadingLayout } from "./readingLayout.ts";
import { objectOf, READABLE, readTarget } from "./readingAddress.ts";
import { common } from "../i18n/common.ts";
import { projects } from "../i18n/projects.ts";
import "./reading-canvas.css";

const copy = projects.canvas;

const Report = deferredView(() => reportModule().then((module) => module.Report));
const Artifact = deferredView(() => artifactsModule().then((module) => module.Artifact));
const Resource = deferredView(() => libraryModule().then((module) => module.Resource));
const Note = deferredView(() => noteModule().then((module) => module.Note));

const NEW_ID = "new";

async function startIn(project: string, firstMessage: string) {
  const folder = new URLSearchParams(location.search).get("folder");
  const created = await request<ConversationSummary>("POST", "/api/conversations", { project, title: titleFrom(firstMessage) });
  if (folder) await request("POST", `/api/projects/${project}/placements`, { kind: "conversation", ref: created.id, folder }).catch(() => undefined);
  // The blank one gives its place to the conversation it became, once its first message is on the way.
  window.setTimeout(() => navigate({ page: "project", params: { id: project, read: `/c/${created.id}` } }, true), 0);
  return created.id;
}

/** A blank conversation is opened to write in: its composer takes the focus, as a new chat's does. */
function BlankConversation({ children }: { children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const frame = requestAnimationFrame(() => box.current?.querySelector<HTMLTextAreaElement>("textarea")?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, []);
  return <div ref={box} className="chat">{children}</div>;
}

type Tab = { target: PageTarget; title?: string; kept: boolean };
type Canvas = { tabs: Tab[]; positions: Map<string, number> };

/** The member read beside the main one now (§135), from the address. */
const besideNow = () => readTarget(new URLSearchParams(location.search).get("beside") ?? undefined);

/** The project page reading `read`, with `beside` in the second pane unless it is the same object. */
const pair = (project: string, read: PageTarget, beside: PageTarget | undefined): PageTarget =>
  ({ page: "project", params: { id: project, read: urlOf(read), ...(beside && objectOf(beside) !== objectOf(read) ? { beside: urlOf(beside) } : {}) } });

/** Open a member in the project's canvas: a preview unless its tab is already there. The address names what is read;
 * a member read beside it stays beside (§135). */
export function useReadInProject(project: string) {
  const [, setCanvas] = useViewState<Canvas>(`project:${project}:canvas`, () => ({ tabs: [], positions: new Map() }));
  return (target: PageTarget, options: { title?: string; replace?: boolean } = {}) => {
    setCanvas((canvas) => ({ ...canvas, tabs: withTab(canvas.tabs, target, options.title) }));
    navigate(pair(project, target, besideNow()), options.replace);
  };
}

function withTab(tabs: Tab[], target: PageTarget, title?: string): Tab[] {
  const at = tabs.findIndex((tab) => objectOf(tab.target) === objectOf(target));
  if (at >= 0) return tabs.map((tab, index) => (index === at ? { ...tab, target, title: title ?? tab.title } : tab));
  const preview = tabs.findIndex((tab) => !tab.kept);
  const opened: Tab = { target, ...(title ? { title } : {}), kept: false };
  return preview >= 0 ? tabs.map((tab, index) => (index === preview ? opened : tab)) : [...tabs, opened];
}

/** A click on a link to a readable member inside `children` opens it in the canvas; other links keep their address. */
export function ReadsInCanvas({ project, id, className, beside, children }: { project: string; id?: string; className?: string; beside?: boolean; children: ReactNode }) {
  const read = useReadInProject(project);
  const capture = (event: MouseEvent<HTMLElement>) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = (event.target as Element).closest?.<HTMLAnchorElement>("a[href]");
    if (!link || link.target || link.hasAttribute("download") || link.dataset.fullPage !== undefined) return;
    const url = new URL(link.href, location.href);
    if (url.origin !== location.origin) return;
    const target = readTarget(url.pathname + url.search);
    if (!target) return;
    event.preventDefault();
    event.stopPropagation();
    // A list row names its object; any other link's words ("Open", "Source artifact") do not. A link to another place in
    // the object being read (a section, a run) moves within its tab rather than adding a step to Back.
    const title = link.querySelector(".list-title")?.textContent?.trim();
    const query = new URLSearchParams(location.search);
    const there = beside ? besideNow() : undefined;
    // In the second pane, another place in the object it reads stays in that pane (§135).
    if (there && objectOf(there) === objectOf(target)) { const main = readTarget(query.get("read") ?? undefined); if (main) navigate(pair(project, main, target), true); return; }
    const here = readTarget(query.get("read") ?? undefined);
    read(target, { ...(title ? { title } : {}), replace: here !== undefined && objectOf(here) === objectOf(target) });
  };
  return <div id={id} className={className} onClickCapture={capture}>{children}</div>;
}

/** The canvas itself: tabs over the reader of the member the address names. */
export function ReadingCanvas({ project, reading, beside, titleOf }: { project: string; reading: PageTarget; beside?: PageTarget | undefined; titleOf(target: PageTarget): string | undefined }) {
  const [canvas, setCanvas] = useViewState<Canvas>(`project:${project}:canvas`, () => ({ tabs: [], positions: new Map() }));
  const read = useReadInProject(project);
  const body = useRef<HTMLDivElement>(null);
  const panel = useId();
  const active = objectOf(reading);
  const second = beside && objectOf(beside) !== active ? beside : undefined;
  const layout = useReadingLayout();
  const panes = useRef<HTMLDivElement>(null);
  const asideId = useId();
  const besideId = useId();
  // The main reader's side column (§131 addendum) is hosted here unless two readers share the width; then each keeps
  // its own inline. Only crossing the width where the column stops fitting beside the text renders the canvas again, so
  // a seam moving next to it never re-renders the readers.
  const [asideElement, setAsideElement] = useState<HTMLElement | null>(null);
  const [claimed, setClaimed] = useState<AsideClaim>();
  const claim = useCallback((aside: AsideClaim) => {
    setClaimed(aside);
    return () => setClaimed((now) => (now === aside ? undefined : now));
  }, []);
  const host = useMemo(() => (second ? null : { element: asideElement, claim }), [second, asideElement, claim]);
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    const element = panes.current;
    if (!element) return;
    const measure = () => setNarrow(element.clientWidth < ASIDE_BESIDE_FROM);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  // Beside the text the column keeps the viewer's choice; over the text it opens only when asked for, for this reading.
  const [over, setOver] = useState(false);
  useLayoutEffect(() => setOver(false), [active, narrow]);
  const asideOpen = Boolean(claimed && !second && (narrow ? over : layout.asides[claimed.key] ?? claimed.defaultOpen));
  // Opened over the text, the column takes focus once it shows; closed from inside it, focus returns to its button.
  const focusAside = useRef(false);
  const openAside = (open: boolean, focus = false) => {
    if (!claimed) return;
    if (narrow) setOver(open);
    else setReadingLayout((now) => ({ asides: { ...now.asides, [claimed.key]: open } }));
    focusAside.current = open && focus;
    if (!open && focus) document.querySelector<HTMLElement>(`[aria-controls="${CSS.escape(asideId)}"]`)?.focus();
  };
  useLayoutEffect(() => {
    if (!asideOpen || !focusAside.current) return;
    focusAside.current = false;
    document.getElementById(asideId)?.focus();
  }, [asideOpen]);
  const paneStyle = { "--aside": `${layout.aside}px`, "--beside-share": String(layout.share) } as CSSProperties;
  const setPaneProperty = (name: string, value: string) => panes.current?.style.setProperty(name, value);
  const paneWidth = () => panes.current?.clientWidth ?? 0;
  // An address reached by Back, a reload or a link names a member that may have no tab yet: it opens as the preview,
  // and one read beside is kept, so the next preview does not take its place.
  useLayoutEffect(() => {
    setCanvas((current) => {
      let tabs = current.tabs;
      const tab = tabs.find((item) => objectOf(item.target) === active);
      if (!tab || urlOf(tab.target) !== urlOf(reading)) tabs = withTab(tabs, reading);
      if (second) {
        const there = tabs.find((item) => objectOf(item.target) === objectOf(second));
        tabs = there ? tabs.map((item) => (item === there ? { ...item, target: second, kept: true } : item)) : [...tabs, { target: second, kept: true }];
      }
      return tabs === current.tabs ? current : { ...current, tabs };
    });
  }, [urlOf(reading), second ? urlOf(second) : ""]);
  usePageReadingPosition(body, urlOf(reading), undefined, canvas.positions);
  const tabs = canvas.tabs.some((tab) => objectOf(tab.target) === active) ? canvas.tabs : withTab(canvas.tabs, reading);
  const current = tabs.find((tab) => objectOf(tab.target) === active)!;
  const name = (tab: Tab) => titleOf(tab.target) ?? tab.title ?? common.pages[tab.target.page];
  const keep = (tab: Tab) => setCanvas((previous) => ({ ...previous, tabs: previous.tabs.map((item) => (objectOf(item.target) === objectOf(tab.target) ? { ...item, kept: true } : item)) }));
  const close = (tab: Tab) => {
    const index = tabs.findIndex((item) => objectOf(item.target) === objectOf(tab.target));
    const rest = tabs.filter((_, at) => at !== index);
    setCanvas((previous) => ({ ...previous, tabs: previous.tabs.filter((item) => objectOf(item.target) !== objectOf(tab.target)) }));
    // The close button leaves with its tab: focus goes to the tab read next, which is already there.
    const focusTab = (target: PageTarget) => document.getElementById(`${panel}-tab-${objectOf(target)}`)?.focus();
    if (second && objectOf(tab.target) === objectOf(second)) { navigate(pair(project, reading, undefined), true); focusTab(reading); return; }
    if (objectOf(tab.target) !== active) { focusTab(reading); return; }
    const next = second ?? rest[Math.min(index, rest.length - 1)]?.target;
    navigate(next ? pair(project, next, undefined) : { page: "project", params: { id: project } }, true);
    if (next) focusTab(next);
  };
  /** Read `target` in the second pane, or close that pane. */
  const putBeside = (target: PageTarget | undefined) => navigate(pair(project, reading, target));
  const swap = () => second && navigate(pair(project, second, reading), true);
  const move = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const next = event.key === "ArrowRight" ? index + 1 : event.key === "ArrowLeft" ? index - 1 : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : undefined;
    if (next === undefined || !tabs[(next + tabs.length) % tabs.length]) return;
    event.preventDefault();
    const tab = tabs[(next + tabs.length) % tabs.length]!;
    read(tab.target);
    requestAnimationFrame(() => document.getElementById(`${panel}-tab-${objectOf(tab.target)}`)?.focus());
  };
  // A reader's own navigation stays in its tab when it is to a readable member; anything else leaves for its page.
  const scoped = (target: PageTarget, replace = false) => (READABLE.has(target.page) ? read(target, { replace: replace || objectOf(target) === active }) : navigate(target, replace));
  return (
    <section className="reading-canvas" aria-label={copy.reading}>
      <div className="reading-canvas-bar">
        <div className="reading-canvas-tabs" role="tablist" aria-label={copy.open}>
          {tabs.map((tab, index) => {
            const selected = objectOf(tab.target) === active;
            return (
              <div key={objectOf(tab.target)} className="reading-canvas-tab" data-selected={selected || undefined} data-preview={!tab.kept || undefined} data-beside={(second && objectOf(tab.target) === objectOf(second)) || undefined}>
                <button
                  id={`${panel}-tab-${objectOf(tab.target)}`}
                  role="tab"
                  aria-selected={selected}
                  aria-controls={panel}
                  tabIndex={selected ? 0 : -1}
                  title={tab.kept ? name(tab) : copy.previewTab(name(tab))}
                  onClick={() => (second && objectOf(tab.target) === objectOf(second) ? swap() : !selected && read(tab.target))}
                  onDoubleClick={() => keep(tab)}
                  onKeyDown={(event) => move(event, index)}
                >
                  <Icon name={ICON[tab.target.page] ?? "file"} size={14} />
                  <span>
                    {name(tab)}
                    {second && objectOf(tab.target) === objectOf(second) ? <span className="reading-canvas-beside-tag"> · {copy.readBeside}</span> : null}
                  </span>
                </button>
                <button className="reading-canvas-close" aria-label={copy.closeNamed(name(tab))} title={common.actions.close} onClick={() => close(tab)}><Icon name="close" size={12} /></button>
              </div>
            );
          })}
        </div>
        <div className="reading-canvas-actions">
          {current.kept ? null : <button className="button quiet small" onClick={() => keep(current)}><Icon name="pin" size={14} />{copy.keepOpen}</button>}
          {claimed && !second ? <button className="button quiet small" aria-pressed={asideOpen} aria-controls={asideId} title={asideOpen ? copy.hide(claimed.label.toLowerCase()) : copy.showBeside(claimed.label.toLowerCase())} onClick={() => openAside(!asideOpen, narrow)}><Icon name="panel" size={14} />{claimed.label}</button> : null}
          {!second && tabs.length > 1 ? <label className="reading-canvas-beside"><Icon name="panel" size={14} /><span className="sr-only">{copy.readBeside}</span>
            <select className="input" value="" onChange={(event) => { const tab = tabs.find((item) => objectOf(item.target) === event.target.value); if (tab) putBeside(tab.target); }}>
              <option value="">{copy.readBesideOption}</option>
              {tabs.filter((tab) => objectOf(tab.target) !== active).map((tab) => <option key={objectOf(tab.target)} value={objectOf(tab.target)}>{name(tab)}</option>)}
            </select>
          </label> : null}
          <a className="button quiet small" href={urlOf(reading)} data-full-page="" onClick={(event) => { if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; event.preventDefault(); navigate(reading); }}><Icon name="open" size={14} />{copy.openFullPage}</a>
        </div>
      </div>
      <NavigatorScope value={scoped}>
        <Embedded.Provider value={true}>
          <div ref={panes} className="reading-canvas-panes" style={paneStyle} data-split={second ? "" : undefined} data-aside={asideOpen ? (narrow ? "over" : "beside") : undefined}>
            <ReadsInCanvas project={project} className="reading-canvas-frame">
              <div
                ref={body}
                id={panel}
                role="tabpanel"
                aria-label={name(current)}
                className="reading-canvas-body"
                data-reader={reading.page}
                tabIndex={-1}
                inert={asideOpen && narrow ? true : undefined}
                onInputCapture={() => { if (!current.kept) keep(current); }}
              >
                <Boundary reset={urlOf(reading)}>
                  <AsideHost.Provider value={host}>
                    <Reader key={active} project={project} target={reading} onOpenPage={(target) => scoped(target)} />
                  </AsideHost.Provider>
                </Boundary>
              </div>
            </ReadsInCanvas>
            {second ? <>
              <Seam
                label={copy.readersWidth}
                controls={besideId}
                value={Math.round(besideShare(layout.share, paneWidth()) * paneWidth())}
                current={() => Math.round(besideShare(layout.share, paneWidth()) * paneWidth())}
                direction={-1}
                limits={() => ({ min: PANE_MIN, max: paneWidth() - PANE_MIN })}
                apply={(width) => setPaneProperty("--beside-share", String(width / Math.max(1, paneWidth())))}
                commit={(width) => width !== null && setReadingLayout(() => ({ share: besideShare(width / Math.max(1, paneWidth()), paneWidth()) }))}
                reset={() => { setPaneProperty("--beside-share", "0.5"); setReadingLayout(() => ({ share: 0.5 })); }}
              />
              <BesidePane key={objectOf(second)} id={besideId} project={project} target={second} title={name(tabs.find((tab) => objectOf(tab.target) === objectOf(second)) ?? { target: second, kept: true })} positions={canvas.positions} onSwap={swap} onClose={() => { putBeside(undefined); document.getElementById(`${panel}-tab-${active}`)?.focus(); }} onStay={(target) => navigate(pair(project, reading, target), true)} onLeave={scoped} />
            </> : <>
              {asideOpen && claimed ? <Seam
                label={copy.asideWidth(claimed.label.toLowerCase())}
                controls={asideId}
                value={layout.aside}
                direction={-1}
                limits={() => ({ min: ASIDE.min, max: Math.min(ASIDE.max, paneWidth() - 360) })}
                closeBelow={ASIDE.closeBelow}
                apply={(width, closing) => { setPaneProperty("--aside", `${width}px`); panes.current?.toggleAttribute("data-aside-closing", closing); }}
                commit={(width) => (width === null ? openAside(false) : setReadingLayout(() => ({ aside: width })))}
                reset={() => { setPaneProperty("--aside", `${ASIDE.initial}px`); setReadingLayout(() => ({ aside: ASIDE.initial })); }}
              /> : null}
              <aside
                id={asideId}
                className="reading-canvas-aside"
                role={asideOpen && narrow ? "dialog" : undefined}
                aria-modal={asideOpen && narrow ? true : undefined}
                aria-label={claimed ? copy.asideOf(claimed.label, name(current)) : undefined}
                hidden={!asideOpen}
                tabIndex={-1}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && narrow) {
                    event.stopPropagation();
                    openAside(false, true);
                    return;
                  }
                  if (event.key === "Tab" && asideOpen && narrow) {
                    const focusables = [...event.currentTarget.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')];
                    if (!focusables.length) return;
                    const first = focusables[0]!;
                    const last = focusables[focusables.length - 1]!;
                    if (event.shiftKey && (document.activeElement === first || document.activeElement === event.currentTarget)) {
                      event.preventDefault();
                      last.focus();
                    } else if (!event.shiftKey && document.activeElement === last) {
                      event.preventDefault();
                      first.focus();
                    }
                  }
                }}
              >
                <header className="reading-canvas-aside-head">
                  <span>{claimed?.label}</span>
                  <button type="button" className="icon-button" aria-label={copy.hide(claimed?.label.toLowerCase() ?? copy.sideColumn)} title={copy.hideButton} onClick={() => openAside(false, true)}><Icon name="close" size={14} /></button>
                </header>
                <div ref={setAsideElement} className="reading-canvas-aside-body" />
              </aside>
            </>}
          </div>
        </Embedded.Provider>
      </NavigatorScope>
    </section>
  );
}

const ICON: Partial<Record<PageName, string>> = { study: "chart", artifact: "flask", resource: "book", note: "file", conversation: "chat" };

/** The second reader (§135): its own header, scroll and reading place. Its reader's navigation within its own object
 * stays here; anything else goes where the main pane's would. */
function BesidePane({ id, project, target, title, positions, onSwap, onClose, onStay, onLeave }: {
  id: string; project: string; target: PageTarget; title: string; positions: Map<string, number>;
  onSwap(): void; onClose(): void; onStay(target: PageTarget): void; onLeave(target: PageTarget, replace?: boolean): void;
}) {
  const body = useRef<HTMLDivElement>(null);
  usePageReadingPosition(body, urlOf(target), undefined, positions);
  const go = (next: PageTarget, replace = false) => (READABLE.has(next.page) && objectOf(next) === objectOf(target) ? onStay(next) : onLeave(next, replace));
  return (
    <section id={id} className="reading-canvas-beside-pane" aria-label={copy.beside(title)}>
      <header className="reading-canvas-beside-head">
        <Icon name={ICON[target.page] ?? "file"} size={14} />
        <span title={title}>{title}</span>
        <button type="button" className="button quiet small" onClick={onSwap} title={copy.swapHint}>{copy.swap}</button>
        <button type="button" className="icon-button" aria-label={copy.closeBeside(title)} title={common.actions.close} onClick={onClose}><Icon name="close" size={14} /></button>
      </header>
      <NavigatorScope value={go}>
        <ReadsInCanvas project={project} className="reading-canvas-frame" beside>
          <div ref={body} className="reading-canvas-body" data-reader={target.page} tabIndex={-1}>
            <Boundary reset={urlOf(target)}>
              <Reader project={project} target={target} onOpenPage={(next) => go(next)} />
            </Boundary>
          </div>
        </ReadsInCanvas>
      </NavigatorScope>
    </section>
  );
}

function Reader({ project, target, onOpenPage }: { project: string; target: PageTarget; onOpenPage(target: PageTarget): void }) {
  const viewFor = useContext(ConversationViews);
  const conversations = useConversations();
  const { params } = target;
  switch (target.page) {
    case "study":
      return <Report id={params.id!} {...(params.run ? { run: params.run } : {})} />;
    case "artifact":
      return <Artifact id={params.id!} publication={params.publication} />;
    case "resource":
      return <Resource id={params.id!} {...(params.section ? { section: params.section } : {})} {...(params.revision ? { revision: params.revision } : {})} />;
    case "note":
      return <Note path={params.path!} />;
    case "conversation":
      if (params.id === NEW_ID) return <BlankConversation><Conversation create={(first) => startIn(project, first)} viewState={viewFor(`new:${project}`)} project={project} onOpenPage={onOpenPage} /></BlankConversation>;
      // A conversation read here has the composer it has on its own page: its mode and its model (maintainer 2026-10-30), plus quick access to its Tasks.
      return (
        <div className="chat">
          <div className="row between" style={{ padding: "8px 16px", borderBottom: "1px solid var(--line-subtle)" }}>
            <span className="faint" style={{ fontSize: "0.78125rem" }}>{conversations.get(params.id!)?.title ?? common.pages.conversation}</span>
            <ConversationTaskHeader conversation={params.id!} />
          </div>
          <Conversation id={params.id!} {...(params.at ? { at: Number(params.at) } : {})} viewState={viewFor(params.id!)} project={project} asksFirst={conversations.get(params.id!)?.decisions === "approve"} planOnly={conversations.get(params.id!)?.decisions === "plan"} controls={<ConversationControls conversation={conversations.get(params.id!)} view={viewFor(params.id!)} onChange={() => undefined} />} onOpenPage={onOpenPage} />
        </div>
      );
    default:
      return null;
  }
}
