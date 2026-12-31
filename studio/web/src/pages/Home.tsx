// Start here: an idea or a document becomes a conversation with the research copilot.

import { useEffect, useId, useRef, useState } from "react";
import { type ConversationSummary, get, request, titleFrom, upload } from "../api.ts";
import { navigate, pageLink } from "../router.ts";
import { Icon } from "../ui/icons.tsx";
import { isImeComposing } from "../ui/ime.ts";
import { ErrorNote, useLoad, when } from "../ui/kit.tsx";
import type { ProjectSummary } from "../ui/projects.tsx";
import { useViewState } from "../ui/viewState.ts";
import { MenuButton, MenuChoices, MenuSection } from "../ui/menu.tsx";
import { NeedsYou } from "../ui/NeedsYou.tsx";
import { GettingStarted } from "../ui/Guide.tsx";
import { STARTERS } from "../ui/starters.ts";
import { untouched } from "../ui/recentConversations.ts";
import { withSpoken } from "../ui/recording.ts";
import { VoiceInput } from "../ui/VoiceInput.tsx";
import { WorkFigure } from "../chat/WorkFigure.tsx";
import { home as copy } from "../i18n/home.ts";
import { common } from "../i18n/common.ts";

type SourcePage = { page: string; params: Record<string, string> };
type HomeMode = NonNullable<ConversationSummary["decisions"]>;
type HomeDraft = { text: string; mode?: HomeMode; busy: boolean; error?: unknown; conversation?: string; attempt?: { text: string; view?: SourcePage; requestId: string } };

const HOME_MODES: { value: HomeMode; label: string; icon: string; hint: string }[] = [
  { value: "auto", label: copy.modes.auto, icon: "bolt", hint: copy.modes.autoHint },
  { value: "approve", label: copy.modes.approve, icon: "ask", hint: copy.modes.approveHint },
  { value: "plan", label: copy.modes.plan, icon: "plan", hint: copy.modes.planHint },
];

/** Decorative work diagrams, never a preview of measured performance. */
function ResearchIllustration({ kind }: { kind: (typeof STARTERS)[number]["kind"] }) {
  return <svg className="home-guide-art" viewBox="0 0 160 100" fill="none" stroke="currentColor" strokeWidth="1" aria-hidden="true">
    {kind === "strategy" ? <>
      <rect x="30" y="14" width="104" height="69" rx="8" className="guide-sheet" />
      <path d="M30 33h104M49 14v69M70 33v50M91 33v50M112 33v50" opacity=".22" />
      <path d="M59 46h13M80 57h13M101 68h13" strokeWidth="4" strokeLinecap="round" opacity=".65" />
      <circle cx="126" cy="76" r="14" className="guide-seal" />
      <path d="m120 76 4 4 8-9" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </> : kind === "factor" ? <>
      <circle cx="84" cy="48" r="34" opacity=".2" />
      <ellipse cx="84" cy="48" rx="59" ry="19" transform="rotate(-24 84 48)" opacity=".35" />
      <path d="M84 10v76M46 48h76" strokeDasharray="3 4" opacity=".25" />
      <circle cx="84" cy="48" r="20" className="guide-seal" />
      <path d="M91 36h-3a5 5 0 0 0-5 5v19a5 5 0 0 1-5 5h-3M77 46h15" strokeWidth="2" strokeLinecap="round" />
      <circle cx="135" cy="27" r="4" fill="currentColor" stroke="none" opacity=".7" />
      <circle cx="40" cy="71" r="3" fill="currentColor" stroke="none" opacity=".4" />
    </> : <>
      <rect x="57" y="9" width="67" height="78" rx="5" transform="rotate(10 57 9)" opacity=".2" className="guide-sheet" />
      <rect x="37" y="13" width="67" height="78" rx="5" transform="rotate(-8 37 13)" className="guide-sheet" />
      <path d="m48 31 41-6M50 42l31-4M52 53l40-6M54 64l25-4" opacity=".4" strokeWidth="2" strokeLinecap="round" />
      <rect x="47" y="38" width="45" height="11" rx="2" transform="rotate(-8 47 38)" fill="currentColor" stroke="none" opacity=".12" />
      <circle cx="111" cy="73" r="13" className="guide-seal" />
      <path d="m106 73 4 4 7-8" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
    </>}
  </svg>;
}

export function Home({ onConversations, onHistory }: { onConversations(): void; onHistory(): void }) {
  const [draft, setDraft] = useViewState<HomeDraft>("home-draft", () => ({ text: "", mode: "auto", busy: false }));
  const { text, busy, error } = draft;
  const mode: HomeMode = draft.mode ?? "auto";
  const setText = (text: string) => setDraft((previous) => ({ ...previous, text }));
  const setMode = (next: HomeMode) => setDraft((previous) => ({ ...previous, mode: next }));
  const currentMode = HOME_MODES.find((m) => m.value === mode) ?? HOME_MODES[0]!;
  const file = useRef<HTMLInputElement>(null);
  const question = useRef<HTMLTextAreaElement>(null);
  const [example, setExample] = useState<(typeof STARTERS)[number]>();
  const exampleId = useId(), preview = useRef<HTMLDivElement>(null), exampleTrigger = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (example) preview.current?.focus(); }, [example]);
  const inFlight = useRef(false);
  const active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const conversations = useLoad(get<{ conversations: ConversationSummary[] }>("/api/conversations"), []);
  const projects = useLoad(get<{ projects: ProjectSummary[] }>("/api/projects"), []);
  const hasContinuation = Boolean(projects.loading || conversations.loading || projects.error || conversations.error || projects.value?.projects.length || conversations.value?.conversations.length);
  const chooseExample = (suggestion: (typeof STARTERS)[number], trigger: HTMLButtonElement) => {
    if (busy) return;
    if (text.trim() && text !== suggestion.question) {
      exampleTrigger.current = trigger;
      if (example === suggestion) preview.current?.focus();
      else setExample(suggestion);
    } else {
      setExample(undefined); setText(suggestion.question); question.current?.focus();
    }
  };

  // `view` is the object the message is about (an uploaded document): the agent is told which, the user's words stay plain.
  const deliver = async (message: string, origin: string, view?: SourcePage) => {
    const source = view ?? draft.attempt?.view;
    const attempt = draft.attempt?.text === message && JSON.stringify(draft.attempt.view) === JSON.stringify(source) ? draft.attempt : { text: message, view: source, requestId: crypto.randomUUID() };
    setDraft((previous) => ({ ...previous, attempt }));
    const conversation = draft.conversation ?? (await request<ConversationSummary>("POST", "/api/conversations", { title: titleFrom(message) })).id;
    setDraft((previous) => ({ ...previous, conversation }));
    if (mode !== "auto") {
      await request("PATCH", `/api/conversations/${conversation}`, { decisions: mode });
    }
    await request("POST", `/api/conversations/${conversation}/messages`, { text: message, requestId: attempt.requestId, ...(source ? { view: source } : {}) });
    setDraft((previous) => ({ ...previous, text: previous.text.trim() === message.trim() ? "" : previous.text, conversation: undefined, attempt: undefined }));
    onConversations();
    if (active.current && location.pathname + location.search === origin) navigate({ page: "conversation", params: { id: conversation } });
  };
  const start = async (message: string) => {
    if (busy || inFlight.current || !message.trim()) return;
    inFlight.current = true;
    const origin = location.pathname + location.search;
    setDraft((previous) => ({ ...previous, busy: true, error: undefined }));
    try {
      await deliver(message, origin);
    } catch (failure) {
      setDraft((previous) => ({ ...previous, error: failure }));
      onConversations();
    } finally {
      inFlight.current = false;
      setDraft((previous) => ({ ...previous, busy: false }));
    }
  };

  const attach = async (picked: File | undefined) => {
    if (!picked || busy || inFlight.current) return;
    inFlight.current = true;
    const submitted = text;
    const origin = location.pathname + location.search;
    setDraft((previous) => ({ ...previous, busy: true, error: undefined }));
    try {
      const resource = await upload(picked);
      const message = submitted.trim() || copy.uploaded(String(resource.title ?? picked.name));
      if (!submitted.trim()) setDraft((previous) => previous.text === submitted ? { ...previous, text: message } : previous);
      await deliver(message, origin, { page: "resource", params: { id: String(resource.id ?? "") } });
    } catch (failure) {
      setDraft((previous) => ({ ...previous, error: failure }));
      onConversations();
    } finally {
      inFlight.current = false;
      setDraft((previous) => ({ ...previous, busy: false }));
    }
  };

  return (
    <div className={`page home-page${hasContinuation ? " home-returning" : ""}`}>
      <section className="home-start" aria-labelledby="home-title">
        <div className="home-identity"><span className="home-identity-mark home-identity-figure" aria-hidden="true"><WorkFigure identity="research-assistant" kind="agent" state="done" portrait /></span> {copy.identity}</div>
        <h1 id="home-title">{copy.title}</h1>
        <p className="home-intro">{copy.intro}</p>
        <div className="home-composer">
          <div className="home-question-box" data-guide="composer">
            <input ref={file} type="file" accept=".pdf,.docx,.pptx,.md,.txt" hidden onChange={(event) => { const picked = event.target.files?.[0]; event.target.value = ""; void attach(picked); }} />
            <textarea
              ref={question}
              autoFocus
              rows={2}
              aria-label={copy.question}
              value={text}
              placeholder={copy.placeholder}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Tab" && event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
                  event.preventDefault();
                  const idx = HOME_MODES.findIndex((m) => m.value === mode);
                  setMode(HOME_MODES[(idx + 1) % HOME_MODES.length]!.value);
                  return;
                }
                if (event.key === "Enter" && !event.shiftKey && !isImeComposing(event)) {
                  event.preventDefault();
                  void start(text);
                }
              }}
            />
            <div className="home-composer-footer">
              <button className="icon-button composer-add" title={copy.addDocumentHint} aria-label={copy.addDocument} disabled={busy} onClick={() => file.current?.click()}><Icon name="plus" size={16} /></button>
              <div className="row-menu composer-mode" data-guide="mode">
                <MenuButton
                  trigger={<><Icon name={currentMode.icon} size={13} /> {currentMode.label}</>}
                  triggerClass={`composer-toggle${mode !== "auto" ? " on" : ""}`}
                  triggerTitle={copy.modes.trigger(currentMode.label, currentMode.hint)}
                  disabled={busy}
                  popupClass="composer-mode-menu"
                  placement={{ side: "bottom", align: "start" }}
                >
                  <MenuSection className="composer-mode-head" label={<><span>{copy.modes.title}</span><span><kbd>⇧</kbd> + <kbd>Tab</kbd></span></>}>
                    <MenuChoices value={mode} options={HOME_MODES} onChange={setMode} render={(item) => {
                      const full = HOME_MODES.find((option) => option.value === item.value)!;
                      return <><Icon name={full.icon} size={16} /><span className="composer-mode-text"><span className="composer-mode-name">{full.label}</span><span className="composer-mode-hint">{full.hint}</span></span></>;
                    }} />
                  </MenuSection>
                </MenuButton>
              </div>
              <span className="home-input-hint">{copy.sendHint} <span aria-hidden="true">·</span> {copy.newLineHint}</span>
              {/* Spoken words join the draft and start the conversation as typed ones would (§240). */}
              <VoiceInput disabled={busy} onText={(spoken) => { const message = withSpoken(text, spoken); setText(message); void start(message); }} />
              <button className="send" aria-label={copy.send} title={copy.send} onClick={() => start(text)} disabled={busy || !text.trim()}>
                {busy ? <span className="spinner" /> : <Icon name="arrow" size={16} />}
              </button>
            </div>
          </div>
          {draft.attempt?.view?.page === "resource" ? <div className="home-attachment row">
            <Icon name="book" size={14} /><a className="link-button" {...pageLink({ page: "resource", params: { id: draft.attempt!.view!.params.id! } })}>{copy.uploadedDocument}</a>
            <button className="icon-button" aria-label={copy.removeDocument} disabled={busy} onClick={() => setDraft((previous) => ({ ...previous, attempt: undefined }))}><Icon name="close" size={14} /></button>
          </div> : null}
          <ErrorNote error={error} onRecovered={() => setDraft((previous) => ({ ...previous, error: undefined, conversation: undefined }))} />
          {Boolean(error) && draft.conversation ? <div className="home-send-recovery" role="status"><span>{copy.unconfirmed}</span><a className="link-button small" {...pageLink({ page: "conversation", params: { id: draft.conversation } })}>{copy.openConversation} <Icon name="open" size={12} /></a></div> : null}
          {example ? <div ref={preview} tabIndex={-1} className="home-example-preview" role="region" aria-labelledby={`${exampleId}-title`} onKeyDown={event => {
            if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setExample(undefined); exampleTrigger.current?.focus(); }
          }}>
            <div className="home-example-heading"><Icon name={example.icon} size={15} /><h2 id={`${exampleId}-title`}>{example.title}</h2><span className="faint">{copy.examplePreview}</span></div>
            <p>{example.question}</p>
            <div className="home-example-controls"><span className="faint">{copy.draftKept}</span><button type="button" className="button quiet small" onClick={() => { setExample(undefined); question.current?.focus(); }}>{copy.keepDraft}</button><button type="button" className="button secondary small" disabled={busy} onClick={() => { setText(example.question); setExample(undefined); question.current?.focus(); }}>{copy.replaceDraft}</button></div>
          </div> : null}
        </div>
      </section>
      <GettingStarted />
      <NeedsYou />
      {hasContinuation ? <section className="home-continue" aria-labelledby="home-continue-title">
        <div className="home-section-heading"><h2 id="home-continue-title">{copy.continue}</h2><button className="link-button small" onClick={onHistory}>{copy.allConversations} <Icon name="chevron" size={12} /></button></div>
        <div className="home-continue-grid">
        <section className="home-projects" aria-label={copy.recentProjects}>
            <div className="home-collection-heading"><h3>{copy.projects}</h3><a className="link-button small" {...pageLink({ page: "projects", params: {} })}>{copy.allProjects}</a></div>
            <ErrorNote error={projects.error} />
            {projects.error ? <div className="row"><span className="faint">{projects.value ? copy.lastProjects : copy.projectsUnreadable}</span><button className="button secondary small" disabled={projects.loading} onClick={projects.reload}>{projects.loading ? common.actions.retrying : copy.retryProjects}</button></div> : projects.loading && !projects.value ? <span className="faint" role="status">{copy.readingProjects}</span> : null}
            <div className="home-project-grid">{(projects.value?.projects ?? []).slice(0, 3).map((project) => (
              <a key={project.id} className="home-project" {...pageLink({ page: "project", params: { id: project.id } })}>
                <span className="home-project-icon"><Icon name="folder" size={19} /></span>
                <span className="home-project-copy"><span className="home-project-name">{project.name}</span><span className="faint">{copy.updated(when(project.updated, true))}</span></span>
                <Icon name="chevron" size={14} />
              </a>
            ))}</div>
            {!projects.error && projects.value?.projects.length === 0 ? <div className="faint">{copy.noProjects}</div> : null}
        </section>
        <section className="home-recents" aria-label={copy.recentConversations}>
          <div className="home-collection-heading"><h3>{copy.recentConversations}</h3></div>
          <ErrorNote error={conversations.error} />
          {conversations.error ? <div className="stack"><span className="faint">{conversations.value ? copy.lastConversations : copy.conversationsUnreadable}</span><button className="button secondary small" disabled={conversations.loading} onClick={conversations.reload}>{conversations.loading ? common.actions.retrying : copy.retryConversations}</button></div> : conversations.loading && !conversations.value ? <span className="faint" role="status">{copy.readingConversations}</span> : null}
          {(conversations.value?.conversations ?? []).filter((conversation) => !untouched(conversation)).slice(0, 3).map((conversation) => (
            <a key={conversation.id} className="home-recent" {...pageLink({ page: "conversation", params: { id: conversation.id } })}>
              <Icon name="chat" size={16} />
              <span className="home-recent-copy"><span className="home-recent-title" title={conversation.title}>{conversation.title}</span><span className="faint">{when(conversation.updated)}</span></span>
              <Icon name="chevron" size={13} />
            </a>
          ))}
          {!conversations.error && conversations.value?.conversations.length === 0 ? <div className="faint">{copy.noConversations}</div> : null}
        </section>
        </div>
      </section> : null}
      <section className="home-explore" aria-labelledby="home-explore-title">
        <div className="home-section-heading"><h2 id="home-explore-title">{copy.examples}</h2><span className="faint">{copy.examplesNote}</span></div>
        <div className="home-guides" aria-label={copy.startingPoints} data-guide="examples">
          {STARTERS.map((suggestion) => (
            <button key={suggestion.kind} className={`home-guide home-guide-${suggestion.kind}`} onClick={event => chooseExample(suggestion, event.currentTarget)} disabled={busy}>
              <ResearchIllustration kind={suggestion.kind} />
              <span className="home-guide-icon"><Icon name={suggestion.icon} size={19} /></span>
              <span className="home-guide-copy"><span className="home-guide-title">{suggestion.title}<Icon name="chevron" size={14} /></span><span className="home-guide-detail">{suggestion.detail}</span></span>
              <span className="home-guide-action">{copy.tryExample} <Icon name="open" size={12} /></span>
            </button>
          ))}
        </div>
      </section>
    </div>
  );
}
