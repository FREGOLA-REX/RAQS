// The shell: sidebar navigation and conversations, the routed page, and the assistant panel beside every page.

import { type CSSProperties, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { type PageName, type PageTarget } from "../../src/shared/pages.ts";
import { AUTH_REVOKED, CHANGED, type ConversationSummary, domainAffectedBy, fetchQuery, get, isSessionRevoked, peek, request, resetSessionRevoked, titleFrom } from "./api.ts";
import { ConversationViews } from "./chat/conversationViews.ts";
import { FilesButton } from "./chat/Files.tsx";
import { ConversationTaskHeader } from "./chat/TaskPopovers.tsx";
import { AgentAvatar } from "./chat/Work.tsx";
import { type ConversationViewState, createConversationViewState } from "./chat/model.ts";
import { conversationActor } from "./chat/workAppearance.ts";
import { storedDraft } from "./chat/drafts.ts";
import { ConversationControls, keepConversationField } from "./chat/ConversationControls.tsx";
import { Home } from "./pages/Home.tsx";
import { type ProjectSummary, useProjectNames } from "./ui/projects.tsx";
import { navigate, pageLink, taskLink, useRoute, useRunRoute, useTaskRoute } from "./router.ts";
import { Icon } from "./ui/icons.tsx";
import { Boundary, Card, Page, Spinner, useLoad } from "./ui/kit.tsx";
import { ArtifactEvidence, type EvidenceOrigin } from "./chat/Evidence.tsx";
import { needsYouGroups } from "./ui/needsYouReading.ts";
import { assetFamily } from "./assets/kinds.ts";
import type { NeedsYou as NeedsYouList } from "../../src/shared/needs-you.ts";
import { usePresence } from "./ui/motion.ts";
import { ConversationHistory } from "./ui/ConversationHistory.tsx";
import { NEW_CONVERSATION, objectOf, readTarget } from "./pages/readingAddress.ts";
import { setReadingLayout, SIDEBAR, useReadingLayout } from "./pages/readingLayout.ts";
import { Seam } from "./ui/Seam.tsx";
import { openRowMenu, type ProjectActions } from "./ui/ProjectMenu.tsx";
import { SidebarProject } from "./ui/SidebarProject.tsx";
import { PageSourceOffer } from "./ui/PageSource.tsx";
import { type ConversationActions, ConversationMenu, TitleEditor } from "./ui/ConversationMenu.tsx";
import { announce, failed } from "./ui/changes.ts";
import { ChangeToast } from "./ui/ChangeToast.tsx";
import { ConfirmDialogHost, confirmDialog } from "./ui/ConfirmDialog.tsx";
import { archiveConversation } from "./pages/projectOps.ts";
import { useConversationComposer, useConversationSettings } from "./ui/conversationSettings.ts";
import { usePageReadingPosition } from "./ui/usePageReadingPosition.ts";
import { deferredView } from "./ui/deferredView.tsx";
import { agentPagesModule, reportModule, projectsModule, libraryModule, factorsModule, noteModule, settingsModule, strategyModule, artifactsModule, schedulesModule, documentsModule, marketModule, conversationModule, taskPageModule, tasksOverviewModule } from "./ui/pageModules.ts";
import { offerAsking } from "./ui/askAbout.ts";
import { untouched } from "./ui/recentConversations.ts";
import { GuideProvider } from "./ui/Guide.tsx";
import { common } from "./i18n/common.ts";
import { shell } from "./i18n/shell.ts";
import { localizeAgentName } from "./ui/builtinAgents.ts";

const Conversation = deferredView(() => conversationModule().then(module => module.Conversation));
const TaskPage = deferredView(() => taskPageModule().then(module => module.TaskPage));
const TasksOverview = deferredView(() => tasksOverviewModule().then(module => module.TasksOverview));

const Report = deferredView(() => reportModule().then(module => module.Report));
const AgentPages = deferredView(() => agentPagesModule().then(module => module.AgentPages));
const Projects = deferredView(() => projectsModule().then(module => module.Projects));
const ProjectPage = deferredView(() => projectsModule().then(module => module.ProjectPage));
const Resource = deferredView(() => libraryModule().then(module => module.Resource));
const Market = deferredView(() => marketModule().then(module => module.Market));
const Data = deferredView(() => libraryModule().then(module => module.Data));
const Dataset = deferredView(() => libraryModule().then(module => module.Dataset));
const Strategies = deferredView(() => libraryModule().then(module => module.Strategies));
const Factor = deferredView(() => factorsModule().then(module => module.Factor));
const Factors = deferredView(() => factorsModule().then(module => module.Factors));
const Note = deferredView(() => noteModule().then(module => module.Note));
const Settings = deferredView(() => settingsModule().then(module => module.Settings));
const StrategyPage = deferredView(() => strategyModule().then(module => module.StrategyPage));
const Artifact = deferredView(() => artifactsModule().then(module => module.Artifact));
const Documents = deferredView(() => documentsModule().then(module => module.Documents));
const Schedules = deferredView(() => schedulesModule().then(module => module.Schedules));

const NAV: { page: PageName; icon: string }[] = [
  { page: "home", icon: "home" },
  { page: "projects", icon: "folder" },
  { page: "documents", icon: "book" },
  { page: "strategies", icon: "chart" },
  { page: "data", icon: "database" },
  { page: "factors", icon: "factor" },
  { page: "agents", icon: "spark" },
  { page: "schedules", icon: "clock" },
  { page: "settings", icon: "gear" },
];

/** Detail pages light up the section they belong to. */
const SECTION: Partial<Record<PageName, PageName>> = { study: "documents", artifact: "documents", artifacts: "documents", resource: "documents", resources: "documents", note: "documents", dataset: "data", factor: "factors", project: "projects", agent: "agents", strategy: "strategies" };

export function App() {
  const route = useRoute();
  const taskRoute = useTaskRoute();
  const runRoute = useRunRoute();
  const section = taskRoute || runRoute ? undefined : (SECTION[route.page] ?? route.page);
  const main = useRef<HTMLElement>(null);
  usePageReadingPosition(main, JSON.stringify([route.page, route.params.id ?? route.params.path ?? location.pathname, route.page === "agents" ? route.params.tab ?? "agents" : "", route.page === "agents" ? route.params.skill ?? "" : "", route.page === "strategy" ? route.params.view ?? "overview" : "", route.page === "resource" ? [route.params.revision ?? "latest", route.params.section ?? "first"] : "", route.page === "project" ? route.params.read ?? "" : ""]));
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const conversationViews = useRef(new Map<string, ConversationViewState>());
  const viewFor = useCallback((id: string) => {
    let value = conversationViews.current.get(id);
    // A draft left unsent survives a reload.
    if (!value) { value = createConversationViewState(); if (id !== "new") value.draft = storedDraft(id); conversationViews.current.set(id, value); }
    return value;
  }, []);
  // The assistant beside a page is the Research Assistant with that page in view: closed until asked for, and it
  // remembers whether this viewer left it open.
  const [panel, setPanelState] = useState(() => {
    try {
      return localStorage.getItem("raqs.panel") === "open";
    } catch {
      return false;
    }
  });
  const setPanel = (open: boolean) => {
    setPanelState(open);
    try {
      localStorage.setItem("raqs.panel", open ? "open" : "closed");
    } catch {
      // Storage may be unavailable; the panel still opens and closes for this visit.
    }
  };
  const [assistant, setAssistant] = useState<string>();
  const [followAgent, setFollowAgentState] = useState(() => {
    try {
      return localStorage.getItem("raqs.followAgent") === "on";
    } catch {
      return false;
    }
  });
  const setFollowAgent = (next: boolean) => {
    setFollowAgentState(next);
    try {
      localStorage.setItem("raqs.followAgent", next ? "on" : "off");
    } catch {
      // Storage may be unavailable.
    }
  };
  // On narrow screens the sidebar and the assistant open as sheets over the page; any navigation closes them.
  const [sheet, setSheet] = useState<"nav" | "assistant">();
  useEffect(() => setSheet(undefined), [route]);
  useEffect(() => {
    if (!sheet) return;
    const surface = document.querySelector<HTMLElement>(sheet === "nav" ? ".sidebar" : ".panel");
    const main = document.querySelector<HTMLElement>("main");
    const previous = document.activeElement as HTMLElement | null;
    if (!surface) return;
    const focusable = () => [...surface.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]')].filter((element) => element.getClientRects().length && !element.closest("[inert]"));
    if (main) main.inert = true;
    focusable()[0]?.focus();
    const key = (event: KeyboardEvent) => {
      if (document.querySelector("dialog[open]")) return;
      if (event.key === "Escape") { event.preventDefault(); setSheet(undefined); }
      if (event.key !== "Tab") return;
      const choices = focusable(), first = choices[0], last = choices.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("keydown", key);
      if (main) main.inert = false;
      if (previous?.isConnected) previous.focus();
    };
  }, [sheet]);

  // Full history stays searchable; the sidebar keeps only recent conversations and the one currently open.
  const [archived, setArchived] = useState<ConversationSummary[]>([]);
  // Archived projects are listed under Archived, with their conversations kept with them (maintainer 2026-10-30).
  const [archivedProjects, setArchivedProjects] = useState<ProjectSummary[]>([]);
  const [history, setHistory] = useState<{ project?: string; archived?: boolean }>();
  const [conversationsOpen, setConversationsOpen] = useState(true);
  // Conversations in a project sit under it in the sidebar; the others are listed as before.
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  // What needs the user (§141, from §170's one list): everything that asks for an action on Home, and the decisions by
  // the page they are decided on, strategies and the rest under Agents.
  const [waiting, setWaiting] = useState<Partial<Record<PageName, number>>>({});
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [sessionLocked, setSessionLocked] = useState(() => isSessionRevoked());
  // The sidebar's lists, shared with the pages that show the same reads. Conversations change most and are read on
  // every page change; the rest are read again when older than a few seconds, or at once after the user's own change.
  const refresh = useCallback((changed = false) => {
    if (isSessionRevoked()) return;
    const known = peek(get<{ conversations: ConversationSummary[] }>("/api/conversations"));
    const knownArchived = peek(get<{ conversations: ConversationSummary[] }>("/api/conversations?archived=1"));
    if (known) setConversations(known.conversations);
    if (knownArchived) setArchived(knownArchived.conversations);
    void fetchQuery(get<{ conversations: ConversationSummary[] }>("/api/conversations")).then((value) => setConversations(value.conversations), () => undefined);
    void fetchQuery(get<{ projects: ProjectSummary[] }>("/api/projects", changed ? undefined : 10_000)).then((value) => setProjects(value.projects), () => undefined);
    void fetchQuery(get<NeedsYouList>("/api/needs-you", changed ? undefined : 5_000)).then((value) => {
      const decide = value.items.flatMap((item) => (item.kind === "decide" ? [item] : []));
      const strategies = decide.filter((item) => assetFamily(item.asset.kind) === "strategy").length + (value.counts.decay ?? 0);
      const schedules = value.counts.failed ?? 0;
      setWaiting({ home: needsYouGroups(value).count, strategies, agents: decide.length - (strategies - (value.counts.decay ?? 0)), ...(schedules ? { schedules } : {}) });
    }, () => undefined);
    void fetchQuery(get<{ conversations: ConversationSummary[] }>("/api/conversations?archived=1", changed ? undefined : 30_000)).then((value) => setArchived(value.conversations), () => undefined);
    void fetchQuery(get<{ projects: ProjectSummary[] }>("/api/projects?archived=1", changed ? undefined : 30_000)).then((value) => setArchivedProjects(value.projects), () => undefined);
  }, []);
  useEffect(() => refresh(), [refresh, route.page]);
  useEffect(() => {
    const changed = (event: Event) => {
      if (isSessionRevoked()) return;
      const domain = (event as CustomEvent<{ domain?: string }>).detail?.domain;
      if (domain && !domainAffectedBy("/api/conversations", domain) && !domainAffectedBy("/api/projects", domain)) return;
      refresh(true);
    };
    window.addEventListener(CHANGED, changed);
    return () => window.removeEventListener(CHANGED, changed);
  }, [refresh]);
  const setArchivedState = async (id: string, value: boolean) => {
    await request("PATCH", `/api/conversations/${id}`, { archived: value });
    refresh(true);
    if (value && route.page === "conversation" && route.params.id === id) navigate({ page: "home", params: {} });
  };
  // Archiving the conversation open on its own page leaves it for Home; Undo brings it back (§194.5).
  const archive = async (conversation: ConversationSummary) => {
    try {
      await archiveConversation(conversation, !conversation.archived);
    } catch (failure) {
      failed(shell.couldNotArchive(conversation.title), failure);
      return;
    }
    refresh(true);
    if (!conversation.archived && route.page === "conversation" && route.params.id === conversation.id) navigate({ page: "home", params: {} });
  };
  const current = [...conversations, ...archived].find((item) => item.id === route.params.id);
  const currentArchived = archived.some((item) => item.id === route.params.id);
  // Opening a conversation with something unread in it, such as a scheduled run's answer (§73), reads it.
  const unreadOpened = current?.unread ? current.id : undefined;
  useEffect(() => {
    if (!unreadOpened) return;
    void request("PATCH", `/api/conversations/${unreadOpened}`, { unread: false }).then(() => refresh(true), () => undefined);
  }, [unreadOpened]);
  const [renaming, setRenaming] = useState<string>();
  // What a conversation's row offers (product design §15.5): each action is a labeled item; deleting asks first.
  const rowActions = (conversation: ConversationSummary): ConversationActions => ({
    onRename: () => setRenaming(conversation.id),
    onArchive: archive,
    onChanged: (message) => {
      refresh(true);
      if (message) announce(message);
    },
    onDeleted: (gone) => {
      refresh(true);
      announce(shell.deleted(gone.title));
      if (route.page === "conversation" && route.params.id === gone.id) navigate({ page: "home", params: {} });
      if (route.page === "project" && route.params.read === `/c/${gone.id}`) navigate({ page: "project", params: { id: route.params.id! } });
    },
    onError: (message) => announce(message),
  });
  // What a project's row offers (A+): a conversation in it, its name, archiving it with a way back.
  const setProjectArchived = async (project: ProjectSummary, value: boolean) => {
    await request("POST", `/api/projects/${project.id}/archive`, { archived: value });
    refresh(true);
    if (value && route.page === "project" && route.params.id === project.id) navigate({ page: "projects", params: {} });
  };
  const projectActions: ProjectActions = {
    onNewConversation: (project) => newConversation(project.id),
    onRename: (project) => setRenaming(`project:${project.id}`),
    onArchive: async (project) => {
      try {
        await setProjectArchived(project, true);
      } catch (failure) {
        failed(shell.couldNotArchive(project.name), failure);
        return;
      }
      announce(shell.archivedProject(project.name), () => setProjectArchived(project, false));
    },
  };
  const row = (conversation: ConversationSummary, nested = false) => (
    <ConversationRow key={conversation.id} conversation={conversation} active={visibleConversation === conversation.id} nested={nested} projects={projects} actions={rowActions(conversation)} renaming={renaming === conversation.id} onRenamed={() => (setRenaming(undefined), refresh(true))} />
  );

  // A new conversation is made when its first message is sent (§194.7): in a project it opens blank in the project's
  // canvas, outside one Home's composer is where it starts (it takes the focus). A stray click leaves nothing.
  const newConversation = (project?: string) => {
    if (project) return navigate({ page: "project", params: { id: project, read: NEW_CONVERSATION } });
    if (route.page === "home") document.querySelector<HTMLTextAreaElement>(".home-start textarea")?.focus();
    else navigate({ page: "home", params: {} });
  };
  // The panel resumes the latest conversation with the Research Assistant outside projects; "+" clears it and the next
  // message starts a new one. A loop's or an agent's own conversation is never where the panel picks up.
  const [fresh, setFresh] = useState<ConversationViewState>();
  const createAssistant = async (firstMessage: string) => {
    const opening = viewFor("new");
    const created = await request<ConversationSummary>("POST", "/api/conversations", { title: titleFrom(firstMessage) });
    // Getting a durable id moves the same browser view; pending first-message callbacks still belong to it.
    opening.fresh = true;
    conversationViews.current.set(created.id, opening);
    if (conversationViews.current.get("new") === opening) {
      conversationViews.current.delete("new");
      setAssistant(created.id);
      setFresh(undefined);
    }
    refresh(true);
    return created.id;
  };
  useEffect(() => {
    const latest = conversations.find((item) => item.agent === "copilot" && !item.project);
    if (!assistant && !fresh && latest) setAssistant(latest.id);
  }, [assistant, fresh, conversations]);
  const assistantConversation = [...conversations, ...archived].find((item) => item.id === assistant);
  const openFromConversation = (id: string | undefined, target: PageTarget) => {
    if (id) { setAssistant(id); setFresh(undefined); }
    setPanel(true);
    navigate(target);
  };
  const previousPage = useRef(route);
  useLayoutEffect(() => {
    const from = previousPage.current;
    previousPage.current = route;
    // Opening an object's link from a chat keeps that chat available beside it, without opening the panel.
    if (from.page === "conversation" && from.params.id && SECTION[route.page] && route.page !== "project") {
      const view = viewFor(from.params.id);
      if (view.reading) view.reading.following = false;
      setAssistant(from.params.id);
      setFresh(undefined);
    }
  }, [route]);

  const layout = useReadingLayout();
  const shellBox = useRef<HTMLDivElement>(null);
  const inConversation = !taskRoute && route.page === "conversation";
  useLayoutEffect(() => {
    document.title = `${taskRoute ? (taskRoute.kind === "task" ? shell.title.task : shell.title.tasks) : inConversation ? current?.title ?? shell.title.conversation : common.pages[route.page]} · RAQS`;
  }, [taskRoute?.kind, route.page, inConversation ? current?.title : undefined]);
  // Home, a conversation, a Task page, and a project page are already where you talk to the assistant; elsewhere it can sit beside the page.
  const panelAllowed = !taskRoute && !inConversation && route.page !== "home" && route.page !== "project";
  const showPanel = panel && panelAllowed;
  // Cross-tab auth/session revocation listener: synchronously wipes sensitive in-memory state & drafts and locks UI (C4BV2-08).
  useEffect(() => {
    const onAuthRevoked = (event: Event) => {
      const kind = (event as CustomEvent<{ kind?: string }>).detail?.kind;
      if (kind === "revoked" || kind === "logout") {
        setSessionLocked(true);
        setConversations([]);
        setArchived([]);
        setProjects([]);
        setArchivedProjects([]);
        setWaiting({});
        setAssistant(undefined);
        setHistory(undefined);
        setFresh(undefined);
        setSheet(undefined);
        conversationViews.current.clear();
        try {
          const keys: string[] = [];
          for (let i = 0; i < window.localStorage.length; i += 1) {
            const k = window.localStorage.key(i);
            if (k && k.startsWith("raqs.draft.")) keys.push(k);
          }
          for (const k of keys) window.localStorage.removeItem(k);
        } catch { /* private mode */ }
      } else if (kind === "login") {
        setSessionLocked(false);
        refresh(true);
      }
    };
    window.addEventListener(AUTH_REVOKED, onAuthRevoked);
    return () => window.removeEventListener(AUTH_REVOKED, onAuthRevoked);
  }, [refresh]);

  // A passage selected on a reading page opens this page's assistant with it (§158); offered only where the panel is.
  useEffect(() => (panelAllowed ? offerAsking(() => setPanel(true)) : undefined), [panelAllowed]);
  const navSheet = usePresence(sheet === "nav");
  const assistantSheet = usePresence(panelAllowed && sheet === "assistant");
  const assistantPanel = usePresence(showPanel || (panelAllowed && sheet === "assistant"));
  const visibleConversation = inConversation ? route.params.id : (showPanel || assistantPanel.present || (panelAllowed && sheet === "assistant")) ? assistant : undefined;
  const recent = (items: ConversationSummary[], limit = 8) => {
    const shown = items.filter((item) => !untouched(item)).slice(0, limit);
    const current = items.find((item) => item.id === visibleConversation);
    return current && !shown.includes(current) ? [...shown, current] : shown;
  };
  // Pinned conversations sit at the top, once; the rest by project and recency.
  const pinned = conversations.filter((item) => item.pinned);
  const ungrouped = conversations.filter((item) => !item.project && !item.pinned);
  // What the main area shows, by project and object, so the sidebar opens that project and marks the same row as its
  // page's Contents does (maintainer 2026-10-30).
  const shownProject = route.page === "project" ? route.params.id : inConversation ? current?.project : undefined;
  const shownRead = route.page === "project" ? readTarget(route.params.read) : undefined;
  const shownObject = shownRead ? objectOf(shownRead) : inConversation && route.params.id ? `conversation:${route.params.id}` : undefined;
  const conversationById = new Map([...conversations, ...archived].map((item) => [item.id, item]));
  const previousConversation = useRef<string | undefined>(undefined);
  if (previousConversation.current !== visibleConversation) {
    previousConversation.current = visibleConversation;
    if (visibleConversation && !viewFor(visibleConversation).fresh) viewFor(visibleConversation).initialized = false;
  }
  if (sessionLocked) {
    return (
      <main className="main" id="main-content" data-session-locked="true" style={{ display: "grid", placeItems: "center", minHeight: "100vh", padding: 24 }}>
        <Card>
          <div className="stack" style={{ maxWidth: 420 }}>
            <h1 style={{ margin: 0 }}>{shell.sessionExpiredTitle}</h1>
            <p className="muted" style={{ margin: 0 }}>{shell.sessionExpiredBody}</p>
            <div>
              <button
                className="button primary"
                onClick={() => {
                  resetSessionRevoked();
                  window.location.reload();
                }}
              >
                {shell.sessionReconnect}
              </button>
            </div>
          </div>
        </Card>
      </main>
    );
  }
  return (
    <GuideProvider conversations={conversations} projects={projects}>
    <ConversationViews.Provider value={viewFor}>
    <div ref={shellBox} style={{ "--sidebar-width": `${layout.sidebar}px` } as CSSProperties} className={`shell${showPanel ? " with-panel" : ""}${navSheet.present ? " sheet-nav" : ""}${assistantSheet.present ? " sheet-assistant" : ""}`}>
      {/* The sidebar is as wide as the viewer last dragged it, so long conversation titles can be read. */}
      <div className="sidebar-seam">
        <Seam
          label={shell.sidebarWidth}
          value={layout.sidebar}
          direction={1}
          limits={() => ({ min: SIDEBAR.min, max: Math.min(SIDEBAR.max, window.innerWidth - 640) })}
          apply={(width) => shellBox.current?.style.setProperty("--sidebar-width", `${width}px`)}
          commit={(width) => width !== null && setReadingLayout(() => ({ sidebar: width }))}
          reset={() => { shellBox.current?.style.setProperty("--sidebar-width", `${SIDEBAR.initial}px`); setReadingLayout(() => ({ sidebar: SIDEBAR.initial })); }}
        />
      </div>
      <a className="skip-content" href="#main-content" onClick={(event) => { event.preventDefault(); main.current?.focus({ preventScroll: true }); }}>{shell.skip}</a>
      {navSheet.present ? <div className="scrim" data-exiting={navSheet.exiting} onClick={() => setSheet(undefined)} /> : null}
      <nav className="sidebar" aria-label={shell.workspace} data-exiting={navSheet.present && navSheet.exiting} inert={navSheet.present && navSheet.exiting}>
        <div className="brand">
          <span className="brand-mark">R</span>
          <span>{shell.brand}</span>
        </div>
        {NAV.map((item) => (
          <a
            key={item.page}
            className={`nav-item${section === item.page ? " active" : ""}`}
            data-guide={`nav-${item.page}`}
            aria-label={common.pages[item.page]}
            aria-current={section === item.page ? "page" : undefined}
            aria-describedby={waiting[item.page] ? `nav-waiting-${item.page}` : undefined}
            {...pageLink({ page: item.page, params: {} })}
          >
            <Icon name={item.icon} />
            {common.pages[item.page]}
            {waiting[item.page] ? (
              <>
                <span className="nav-count" aria-hidden="true" title={(item.page === "home" ? shell.needYou : shell.waitingDecision)(waiting[item.page]!)}>{waiting[item.page]}</span>
                <span className="sr-only" id={`nav-waiting-${item.page}`}>{(item.page === "home" ? shell.needYou : shell.waitingDecision)(waiting[item.page]!)}</span>
              </>
            ) : null}
          </a>
        ))}
        <div className="nav-section">
          <button className="nav-section-toggle" aria-expanded={conversationsOpen} aria-controls="nav-conversations" onClick={() => setConversationsOpen(!conversationsOpen)}>
            <Icon name="chevron" size={12} /> {shell.conversations}
          </button>
          <button className="icon-button" title={shell.newConversation} aria-label={shell.newConversation} onClick={() => newConversation()}>
            <Icon name="plus" size={16} />
          </button>
        </div>
        <div id="nav-conversations" hidden={!conversationsOpen}>
          <button className="nav-item nav-history" onClick={() => setHistory({})}>
            <Icon name="search" size={14} /> {shell.allConversations(conversations.length)}
          </button>
          <a className={`nav-item nav-history${taskRoute ? " active" : ""}`} {...taskLink({ kind: "all-tasks" })}>
            <Icon name="plan" size={14} /> {shell.allTasks}
          </a>
          {pinned.length ? <div className="nav-recents">{shell.pinned}</div> : null}
          {pinned.map((conversation) => row(conversation))}
          {projects.map((project) => (
            <SidebarProject
              key={project.id}
              project={project}
              conversations={conversationById}
              {...(shownProject === project.id && shownObject ? { current: shownObject } : {})}
              active={route.page === "project" && route.params.id === project.id && !route.params.read}
              expanded={open[project.id] ?? shownProject === project.id}
              renaming={renaming === `project:${project.id}`}
              actions={projectActions}
              onToggle={() => setOpen({ ...open, [project.id]: !(open[project.id] ?? shownProject === project.id) })}
              onRenamed={() => (setRenaming(undefined), refresh(true))}
              renamingConversation={renaming}
              onConversationRenamed={() => (setRenaming(undefined), refresh(true))}
              conversationMenu={(conversation, placing) => <ConversationMenu conversation={conversation} projects={projects} actions={rowActions(conversation)} {...(placing ? { placing } : {})} />}
            />
          ))}
          {/* A conversation of an archived project stays with it, on the project's page. */}
          {ungrouped.length ? <div className="nav-recents">{shell.recent}</div> : null}
          {recent(ungrouped).map((conversation) => row(conversation))}
          {ungrouped.length > 8 ? <button className="nav-item nav-history" onClick={() => setHistory({ project: "none" })}>{shell.olderConversations}</button> : null}
          {archived.length || archivedProjects.length ? (
              <button className="nav-item nav-archived" onClick={() => setHistory({ archived: true })}>
                <Icon name="archive" size={14} />
                {shell.archived([archived.length ? shell.archivedConversations(archived.length) : "", archivedProjects.length ? shell.archivedProjects(archivedProjects.length) : ""].filter(Boolean).join(", "))}
              </button>
          ) : null}
        </div>
      </nav>
      <main className="main" id="main-content" tabIndex={-1} ref={main}>
        <div className="topbar">
          <button className="icon-button" title={shell.navigation} onClick={() => setSheet("nav")}>
            <Icon name="menu" />
          </button>
          <span className="brand-mark">R</span>
          {panelAllowed ? (
            <button className="icon-button" title={shell.assistant} onClick={() => setSheet("assistant")}>
              <Icon name="chat" />
            </button>
          ) : (
            <span className="icon-button" aria-hidden="true" />
          )}
        </div>
        {taskRoute ? (
          <Boundary reset={taskRoute}>
            {taskRoute.kind === "task" ? (
              <TaskPage key={`${taskRoute.conversation}:${taskRoute.task}`} conversation={taskRoute.conversation} taskId={taskRoute.task} {...(taskRoute.step ? { initialStep: taskRoute.step } : {})} />
            ) : taskRoute.kind === "conversation-tasks" ? (
              <TasksOverview key={taskRoute.conversation} conversation={taskRoute.conversation} />
            ) : (
              <TasksOverview />
            )}
          </Boundary>
        ) : runRoute ? (
          <Boundary reset={runRoute}>
            <RunResolver key={runRoute.id} id={runRoute.id} />
          </Boundary>
        ) : inConversation ? (
          <div className="chat" style={{ flex: 1, minHeight: 0 }}>
            <div className="chat-header">
              <span className={`chat-title${conversationActor(current) ? " with-speaker" : ""}`}>
                <ConversationSpeaker conversation={current}/>
                {current?.project ? <span className="chat-breadcrumb"><a {...pageLink({ page: "project", params: { id: current.project } })}>{projects.find((item) => item.id === current.project)?.name ?? shell.project}</a><span aria-hidden="true">/</span></span> : null}
                {current && renaming === `title:${current.id}` ? (
                  <TitleEditor conversation={current} onDone={() => (setRenaming(undefined), refresh(true))} />
                ) : (
                  <button className="title-button" title={shell.renameConversation} onClick={() => current && setRenaming(`title:${current.id}`)}>
                    {current?.title ?? shell.title.conversation}
                  </button>
                )}
                {currentArchived ? (
                  <span className="archived-flag">
                    {shell.archivedFlag}{" "}
                    <button className="link-button" onClick={() => void setArchivedState(route.params.id!, false)}>
                      {common.actions.restore}
                    </button>
                  </span>
                ) : null}
              </span>
              <div className="row chat-header-actions">
                <ConversationTaskHeader conversation={route.params.id!} />
                <FilesButton conversation={route.params.id!} />
                <LoopLink conversation={route.params.id!} />
                {/* Settings that are not about the next message live in one menu, as chat products keep them (§191). */}
                <details className="chat-menu">
                  <summary className="icon-button" title={common.actions.more} aria-label={shell.conversationSettings}><Icon name="more" size={16} /></summary>
                  <div className="chat-menu-panel">
                    <ProjectPicker conversation={current} projects={projects} view={viewFor(route.params.id!)} onChange={() => refresh(true)} />
                    <label className="chat-menu-row"><span>{shell.follow}</span><FollowToggle value={followAgent} onChange={setFollowAgent} /></label>
                    <button type="button" className="chat-menu-row button quiet small" title={shell.startFreshHint} onClick={() => void confirmDialog(shell.startFreshConfirm).then((ok) => ok && request("POST", `/api/conversations/${route.params.id}/restart`))}>
                      <Icon name="restart" size={14} /> {shell.startFresh}
                    </button>
                  </div>
                </details>
              </div>
            </div>
            <Boundary reset={route.params.id}>
              <Conversation key={route.params.id} id={route.params.id!} {...(route.params.at ? { at: Number(route.params.at) } : {})} asksFirst={current?.decisions === "approve"} planOnly={current?.decisions === "plan"} controls={<ConversationControls conversation={current} view={viewFor(route.params.id!)} onChange={() => refresh(true)} />} followAgent={followAgent} agent={current?.agent} actor={conversationActor(current)} viewState={viewFor(route.params.id!)} project={current?.project} onOpenPage={(target) => openFromConversation(route.params.id, target)} />
            </Boundary>
          </div>
        ) : (
          <>
            {panelAllowed && !showPanel ? (
              <button className="icon-button panel-toggle" title={shell.askAboutPage} onClick={() => setPanel(true)}>
                <Icon name="panel" />
              </button>
            ) : null}
            <Boundary reset={route}>
              <PageView route={route} onConversations={() => refresh(true)} onHistory={() => setHistory({})} />
            </Boundary>
          </>
        )}
      </main>
      {assistantPanel.present ? (
        <aside className="panel" data-exiting={assistantPanel.exiting} inert={assistantPanel.exiting} aria-hidden={assistantPanel.exiting}>
          <div className="chat-header">
            <button className="link-button chat-title" disabled={!assistant} title={shell.openFull} onClick={() => assistant && navigate({ page: "conversation", params: { id: assistant } })}>{assistantConversation?.title ?? shell.assistant}</button>
            <div className="row">
              <FollowToggle value={followAgent} onChange={setFollowAgent} />
              <button
                className="icon-button"
                title={shell.newConversation}
                onClick={() => {
                  const opening = createConversationViewState();
                  conversationViews.current.set("new", opening);
                  setAssistant(undefined);
                  setFresh(opening);
                }}
              >
                <Icon name="plus" size={16} />
              </button>
              <button
                className="icon-button"
                title={common.actions.close}
                onClick={() => {
                  if (sheet) setSheet(undefined);
                  else {
                    setPanel(false);
                    requestAnimationFrame(() => document.querySelector<HTMLButtonElement>(".panel-toggle")?.focus());
                  }
                }}
              >
                <Icon name="close" size={16} />
              </button>
            </div>
          </div>
          <PageSourceOffer route={route} current={assistant} conversations={[...conversations, ...archived]} onUse={(id) => { setAssistant(id); setFresh(undefined); }} />
          <Boundary reset={assistant}>
            <Conversation key={assistant ?? "new"} {...(assistant ? { id: assistant } : { create: createAssistant })} view={route} compact followAgent={followAgent} active={!assistantPanel.exiting && !inConversation} agent={assistantConversation?.agent} actor={conversationActor(assistantConversation)} viewState={viewFor(assistant ?? "new")} project={assistantConversation?.project} onOpenPage={(target) => openFromConversation(assistant, target)} />
          </Boundary>
        </aside>
      ) : null}
      <ChangeToast />
      <ConfirmDialogHost />
      {history ? <ConversationHistory conversations={conversations} archived={archived} projects={[...projects, ...archivedProjects]} archivedProjects={archivedProjects} initial={history} current={visibleConversation} onArchiveChange={setArchivedState} onRestoreProject={(project) => setProjectArchived(project, false)} onClose={() => setHistory(undefined)} /> : null}
    </div>
    </ConversationViews.Provider>
    </GuideProvider>
  );
}

function ConversationSpeaker({ conversation }: { conversation?: ConversationSummary }) {
  const actor = conversationActor(conversation);
  return actor ? <a className="link-button chat-speaker" {...pageLink({ page: "agent", params: { id: actor.id } })} title={shell.answersHere(actor.name)} aria-label={shell.openAgentPage(actor.name)}><AgentAvatar id={actor.id} name={actor.name} size={22}/></a> : null;
}

function ConversationRow({ conversation, active, nested, projects, actions, renaming, onRenamed }: { conversation: ConversationSummary; active: boolean; nested?: boolean; projects: ProjectSummary[]; actions: ConversationActions; renaming: boolean; onRenamed(): void }) {
  if (renaming) {
    return (
      <div className={`nav-row${nested ? " nested" : ""}${active ? " active" : ""}`}>
        <TitleEditor conversation={conversation} onDone={onRenamed} />
      </div>
    );
  }
  const displayAgent = conversation.agentName ? localizeAgentName(conversation.agent, conversation.agentName) : undefined;
  return (
    <div className={`nav-row${nested ? " nested" : ""}${active ? " active" : ""}`} onContextMenu={openRowMenu}>
      <a className="nav-item nav-conversation" {...pageLink({ page: "conversation", params: { id: conversation.id } })} title={displayAgent ? shell.withAgent(conversation.title, displayAgent) : conversation.title}>
        <span className="nav-title">{conversation.title}</span>
        {conversation.unread && !active ? <span className="nav-unread" title={shell.unreadHint} aria-label={shell.unread} /> : null}
        {/* A conversation held directly with an agent other than the Research Assistant shows whom it is with. */}
        {displayAgent ? (
          <span className="nav-agent">
            <AgentAvatar id={conversation.agent} name={displayAgent} size={18} title={shell.with(displayAgent)} />
          </span>
        ) : null}
      </a>
      <ConversationMenu conversation={conversation} projects={projects} actions={actions} />
    </div>
  );
}

/** Which project the conversation belongs to: moving it in brings its notes and reports along. */
function ProjectPicker({ conversation, projects, view, onChange }: { conversation?: ConversationSummary; projects: ProjectSummary[]; view: ConversationViewState; onChange(): void }) {
  const [settings, setSettings] = useConversationSettings(conversation?.id);
  const [composer] = useConversationComposer(view);
  const names = useProjectNames();
  const busy = Boolean(settings.pending || composer.sending || composer.uploading);
  if (!conversation || conversation.agent === "forge" || (!projects.length && !conversation.project)) return null;
  const move = async (project: string) => {
    if (busy) return;
    setSettings({ pending: "project" });
    try {
      await request("PATCH", `/api/conversations/${conversation.id}`, { project: project || null });
      keepConversationField({ id: conversation.id, project: project || undefined }, "project");
      onChange();
    } catch (failure) {
      setSettings((previous) => ({ ...previous, error: failure }));
      onChange();
    } finally {
      setSettings((previous) => ({ ...previous, pending: undefined }));
    }
  };
  return (
    <label className="chat-menu-row"><span>{shell.project}</span><select className="model-picker" aria-label={shell.conversationProject} disabled={busy} value={conversation.project ?? ""} onChange={(event) => void move(event.target.value)} title={settings.error instanceof Error ? settings.error.message : shell.projectHint}>
      <option value="">{shell.noProject}</option>
      {conversation.project && !projects.some((project) => project.id === conversation.project) ? <option value={conversation.project} disabled>{shell.current(names.get(conversation.project) ?? shell.currentProject)}</option> : null}
      {projects.map((project) => (
        <option key={project.id} value={project.id}>
          {project.name}
        </option>
      ))}
    </select></label>
  );
}

/** How the conversation's work proceeds (platform design §191): on its own, choosing reasonable settings and saying so,
 * and asking only when it must (an irreversible or outside action, or a fact only the user has); or asking for approval
 * before key steps. Adopting, publishing, deleting and sending always wait for the user, in either mode. */
function FollowToggle({ value, onChange }: { value: boolean; onChange(value: boolean): void }) {
  return (
    <button className={value ? "icon-button active" : "icon-button"} title={value ? shell.followOn : shell.followOff} aria-pressed={value} onClick={() => onChange(!value)}>
      <Icon name="follow" size={16} />
    </button>
  );
}

function PageView({ route, onConversations, onHistory }: { route: PageTarget; onConversations(): void; onHistory(): void }) {
  switch (route.page) {
    case "home":
      // An address that names no page lands here; say so rather than pretend it was Home.
      return (
        <>
          {location.pathname !== "/" ? <div className="notice-bar">{shell.noPage}</div> : null}
          <Home onConversations={onConversations} onHistory={onHistory} />
        </>
      );
    case "projects":
      return <Projects onConversations={onConversations} />;
    case "project":
      return <ProjectPage id={route.params.id!} {...(route.params.read ? { read: route.params.read } : {})} {...(route.params.beside ? { beside: route.params.beside } : {})} {...(route.params.folder ? { folder: route.params.folder } : {})} onConversations={onConversations} />;
    case "note":
      return <Note path={route.params.path!} />;
    case "documents":
      return <Documents type={route.params.type === "artifacts" || route.params.type === "notes" ? route.params.type : "materials"} {...(route.params.scope ? { scope: route.params.scope } : {})} />;
    case "artifacts":
      return <Documents type="artifacts" />;
    case "artifact":
      return <Artifact key={route.params.id} id={route.params.id!} publication={route.params.publication} />;
    case "study":
      return <Report id={route.params.id!} {...(route.params.run ? { run: route.params.run } : {})} />;
    case "resources":
      return <Documents type="materials" />;
    case "resource":
      return <Resource id={route.params.id!} {...(route.params.section ? { section: route.params.section } : {})} {...(route.params.revision ? { revision: route.params.revision } : {})} />;
    case "data":
      return <Data />;
    case "dataset":
      return <Dataset id={route.params.id!} />;
    case "market":
      return <Market key={`${route.params.dataset}/${route.params.symbol}`} dataset={route.params.dataset!} symbol={route.params.symbol!} {...(route.params.strategy ? { strategy: route.params.strategy } : {})} {...(route.params.run ? { run: route.params.run } : {})} {...(route.params.at ? { at: route.params.at } : {})} />;
    case "factors":
      return <Factors />;
    case "factor":
      return <Factor key={route.params.id} id={route.params.id!} />;
    case "strategies":
      return <Strategies {...(route.params.from ? { from: route.params.from } : {})} />;
    case "strategy":
      return <StrategyPage id={route.params.id!} {...(route.params.view ? { view: route.params.view } : {})} />;
    case "agents":
      return <AgentPages {...(route.params.tab ? { tab: route.params.tab } : {})} {...(route.params.skill ? { skill: route.params.skill } : {})} onConversations={onConversations} />;
    case "agent":
      return <AgentPages id={route.params.id!} onConversations={onConversations} />;
    case "schedules":
      return <Schedules />;
    case "settings":
      return <Settings />;
    default:
      return null;
  }
}

/** Resolves /runs/:id (e.g. opened via Cmd/Ctrl+Click in a new tab) to its Study report (?run=),
 *  or gracefully displays standalone run evidence if the run belongs to no study. */
function RunResolver({ id }: { id: string }) {
  const origin = useLoad(get<EvidenceOrigin>(`/api/evidence/origin?reference=${encodeURIComponent(id)}`, 60_000), [id]);
  useEffect(() => {
    if (origin.value?.study) {
      navigate({ page: "study", params: { id: origin.value.study, run: id } }, true);
    }
  }, [origin.value?.study, id]);
  if (origin.loading && !origin.value) {
    return <Page title={shell.openingRun}><div className="row faint" role="status"><Spinner /> {shell.resolvingRun}</div></Page>;
  }
  if (origin.value?.study) {
    return <Page title={shell.openingReport}><div className="row faint" role="status"><Spinner /> {shell.openingReportShort}</div></Page>;
  }
  return (
    <Page title={origin.value?.label ?? id} subtitle={shell.standaloneRun}>
      <Card>
        <ArtifactEvidence reference={id} />
      </Card>
    </Page>
  );
}

/** In the conversation automatic research runs its rounds in, the way back to what it works on: the strategy it
 * improves, or, for a question (§43.9), which has no page of its own, the conversation that asked it. */
function LoopLink({ conversation }: { conversation: string }) {
  const loops = useLoad(get<{ loops: { strategy: string; name: string; conversation: string | null; kind?: "strategy" | "question"; origin?: string | null }[] }>("/api/improvement"), []);
  const loop = loops.value?.loops.find((item) => item.conversation === conversation);
  if (!loop) return null;
  if (loop.kind === "question") {
    return loop.origin ? (
      <a className="button quiet small" {...pageLink({ page: "conversation", params: { id: loop.origin! } })} title={shell.loopQuestion(loop.name)}>
        {shell.openQuestion}
      </a>
    ) : null;
  }
  return (
    <a className="button quiet small" {...pageLink({ page: "strategy", params: { id: loop.strategy, view: "improvement" } })} title={shell.loopStrategy(loop.name)}>
      {shell.openStrategy}
    </a>
  );
}
