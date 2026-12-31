// Proposal-style build card of an Agent Builder (Forge) conversation: automatic drafting, sandbox trial verification,
// background self-repair, and 1-click adoption — with collapsible details & direct editing when needed.

import { AgentDefinition } from "../assets/AgentDefinition.tsx";
import { Markdown } from "../chat/Markdown.tsx";
import { useOpenPlugin } from "./PluginPreview.tsx";
import { useEffect, useMemo } from "react";
import { get, request } from "../api.ts";
import { pageLink } from "../router.ts";
import { ProseDiff } from "../ui/diff.tsx";
import { Icon } from "../ui/icons.tsx";
import { Details, ErrorNote, Spinner, useLoad } from "../ui/kit.tsx";
import { useViewState } from "../ui/viewState.ts";
import { ConversationOpeningFeedback, useNewConversation } from "../ui/NewConversation.tsx";
import { type DraftDefinition, DraftEditor, TrialAttempts } from "./forgeEditing.tsx";
import { agents as copy } from "../i18n/agents.ts";
import { confirmDialog } from "../ui/ConfirmDialog.tsx";
import "./forge.css";

const text = copy.forge;

type Phase = "brief" | "similar" | "draft" | "review" | "smoke" | "ready" | "published" | "cancelled";
type Named = { id: string; name: string };

/** What a change of an installed plugin does, read from its candidate against the installed version (§210.6). */
function PluginImpact({ impact }: { impact: NonNullable<NonNullable<Forge["candidate"]>["impact"]> }) {
  const line = (label: string, items: Named[]) => items.length ? <div><span className="faint">{label}</span>{items.map((item) => item.name).join(copy.shared.comma)}</div> : null;
  return <div className="stack" style={{ gap: 2 }} aria-label={text.impactLabel}>
    <div className="faint">{text.against}</div>
    {line(text.adds, impact.added)}
    {line(text.changes, impact.changed)}
    {line(text.removes, impact.removed)}
    {!impact.added.length && !impact.changed.length && !impact.removed.length ? <div className="faint">{text.noChanges}</div> : null}
    {line(text.mountedBy, impact.attached)}
  </div>;
}

type PluginDraftShown = {
  name: string;
  description: string;
  version?: string;
  skills: { name: string; description: string; instructions: string; samples: string[]; references?: { name: string; description: string; text?: string; source?: { path: string; sha: string } }[] }[];
  agents: { name: string; description: string; tools: string[]; instructions: string; samples: string[] }[];
  references?: { ref: string; samples: string[] }[];
};

type Forge = {
  phase: Phase;
  auto?: boolean;
  kind?: "agent" | "plugin";
  plugin?: PluginDraftShown;
  pluginBase?: { id: string; version: string; original: PluginDraftShown };
  candidate?: { references?: Record<string, { asset: { kind: string; name: string } }>; impact?: { added: Named[]; changed: Named[]; removed: Named[]; attached: Named[] } };
  revision?: number;
  mode: "new" | "improve";
  brief: Record<string, string | undefined>;
  rounds: { brief: number; review: number; smoke: number };
  similar?: { id: string; name: string; summary: string }[];
  draft?: DraftDefinition;
  draftRevision?: number;
  editor?: string;
  target?: string;
  original?: { name: string; instructions?: string; card?: { summary?: string } };
  mounts?: { id: string; name: string; kind?: "skill" | "plugin" }[];
  smoke?: { results: { task: string; subject?: string; passed: boolean; reasons: string }[] };
  published?: { id: string; version: string };
  reason?: string;
  draftError?: string;
  working?: boolean;
};

const LEGACY_STEPS: { phase: Phase[]; label: string }[] = [
  { phase: ["brief"], label: text.steps.brief },
  { phase: ["similar"], label: text.steps.similar },
  { phase: ["draft", "review"], label: text.steps.draft },
  { phase: ["smoke"], label: text.steps.trial },
  { phase: ["ready", "published"], label: text.steps.adopt },
];

function PluginDraftView({ draft }: { draft: PluginDraftShown }) {
  return <div className="stack" style={{ gap: 10 }}>
    {draft.skills.map((skill) => (
      <section key={`skill:${skill.name}`} className="stack" style={{ gap: 4 }} aria-label={text.skillLabel(skill.name)}>
        <div className="row wrap"><span className="badge">{copy.shared.skill}</span><strong>{skill.name}</strong><span className="faint">{skill.description}</span></div>
        <Details title={copy.shared.instructions}><div className="agent-definition-instructions"><Markdown text={skill.instructions} /></div></Details>
        {skill.references?.length ? (
          <div className="stack" style={{ gap: 2 }} aria-label={text.referencesOf(skill.name)}>
            {skill.references.map((reference) => (
              <Details key={reference.name} title={`references/${reference.name}`}>
                <div className="faint">{reference.description}{reference.source ? text.fromFile(reference.source.path, reference.source.sha.slice(0, 8)) : text.writtenFor}</div>
                {reference.text ? <pre className="code-block">{reference.text.slice(0, 4000)}{reference.text.length > 4000 ? "\n…" : ""}</pre> : null}
              </Details>
            ))}
          </div>
        ) : null}
        <div className="faint">{text.trial(skill.samples.join(" · "))}</div>
      </section>
    ))}
    {draft.agents.map((agent) => (
      <section key={`agent:${agent.name}`} className="stack" style={{ gap: 4 }} aria-label={text.agentLabel(agent.name)}>
        <div className="row wrap"><span className="badge">{copy.shared.agent}</span><strong>{agent.name}</strong><span className="faint">{agent.description}</span></div>
        <div className="row wrap">{agent.tools.map((tool) => <code key={tool} className="badge">{tool}</code>)}</div>
        <Details title={copy.shared.instructions}><div className="agent-definition-instructions"><Markdown text={agent.instructions} /></div></Details>
        <div className="faint">{text.trial(agent.samples.join(" · "))}</div>
      </section>
    ))}
  </div>;
}

// The brief's fields by their server keys, each with the label it is shown under.
const BRIEF: Record<string, string> = { deliverable: text.brief.deliverable, trigger: text.brief.trigger, inputs: text.brief.inputs, audience: text.brief.audience, done_when: text.brief.doneWhen, out_of_scope: text.brief.outOfScope };

export function ForgeCard({ conversation, working = false, hasUserTurn = false }: { conversation: string; working?: boolean; hasUserTurn?: boolean }) {
  const read = useLoad(get<Forge | null>(`/api/conversations/${conversation}/forge`), [conversation]);
  const state = read.value;
  const [view, setView] = useViewState<{ feedback: string; error?: unknown; pending?: string; notice?: string; showTrials: boolean; inspectOpen: boolean; diffOpen: boolean; rebase?: boolean }>(`forge:${conversation}`, () => ({ feedback: "", showTrials: false, inspectOpen: false, diffOpen: false }));
  const gateLock = useMemo(() => ({ busy: false }), [conversation]);
  const opening = useNewConversation(`forge-talk:${conversation}`, () => {});
  const openPlugin = useOpenPlugin();
  const { feedback, error, pending, showTrials, inspectOpen, diffOpen } = view;
  const blocked = Boolean(pending || opening.busy || read.error);
  const settled = Boolean(state && ["published", "cancelled"].includes(state.phase));
  useEffect(() => {
    if (settled) return;
    const timer = setInterval(() => { if (document.visibilityState === "visible") read.reload(); }, 2000);
    return () => clearInterval(timer);
  }, [conversation, settled]);
  if (!state) return <div className="inline-card forge-card">
    <div className="inline-card-title">{text.builder}</div>
    <ErrorNote error={read.error} />
    {read.loading ? <span className="row faint" role="status"><Spinner />{text.reading}</span> : read.error ? <button className="button secondary small" onClick={read.reload}>{text.retry}</button> : <span className="faint">{text.noBuild}</span>}
  </div>;

  const gate = async (name: string, body: Record<string, unknown> = {}) => {
    if (blocked || gateLock.busy) return;
    gateLock.busy = true;
    setView((previous) => ({ ...previous, pending: name, error: undefined, notice: undefined }));
    try {
      const confirmed = await request<{ name?: string }>("POST", `/api/conversations/${conversation}/forge/${name}`, { ...body, revision: state.revision ?? 0 });
      if (name === "changes") setView((previous) => previous.feedback === body.feedback ? { ...previous, feedback: "" } : previous);
      const notice = name === "publish" ? text.published(confirmed.name ?? state.draft?.name ?? state.plugin?.name ?? text.capability, state.kind === "plugin") : (text.notices as Record<string, string>)[name];
      setView((previous) => ({ ...previous, notice }));
      read.reload();
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : String(failure);
      if (/changed since this operation began/i.test(message)) {
        read.reload();
        setView((previous) => ({ ...previous, notice: text.updatedMeanwhile }));
      } else setView((previous) => ({ ...previous, error: failure, ...(/target base changed|rebase/i.test(message) ? { rebase: true } : {}) }));
    } finally {
      gateLock.busy = false;
      setView((previous) => ({ ...previous, pending: undefined }));
    }
  };

  const talk = async () => {
    if (blocked || !state.published) return;
    await opening.start("/api/conversations", { title: state.draft?.name, agent: state.published.id }, text.openingTalk);
  };

  const plugin = state.kind === "plugin";
  const isLegacyGated = state.auto === false && ["brief", "similar"].includes(state.phase);
  const legacySteps = plugin ? LEGACY_STEPS.map((step) => (step.phase.includes("similar") ? { ...step, label: text.steps.similarPlugins } : step.phase.includes("published") ? { ...step, label: text.steps.install } : step)) : LEGACY_STEPS;
  const legacyCurrent = legacySteps.findIndex((step) => step.phase.includes(state.phase));
  const missing = Object.keys(BRIEF).filter((item) => !state.brief[item]);

  const results = state.smoke?.results ?? [];
  const passedCount = results.filter((r) => r.passed).length;
  const pluginSamples = state.plugin ? [...state.plugin.skills, ...state.plugin.agents, ...(state.plugin.references ?? [])].reduce((total, item) => total + item.samples.length, 0) : 0;
  const totalTrials = results.length || (state.draft?.samples.length ?? pluginSamples);
  const effectiveWorking = working || Boolean(state.working);
  const repairing = state.auto !== false && state.phase === "draft" && state.rounds.smoke > 0 && !state.editor && effectiveWorking;
  const repairInterrupted = state.auto !== false && state.phase === "draft" && state.rounds.smoke > 0 && !state.editor && !effectiveWorking;
  const activelyDrafting = state.phase === "draft" && !state.editor && effectiveWorking;
  const draftNotSavedYet = state.phase === "draft" && !state.draft && !state.plugin && !state.editor && !effectiveWorking && (hasUserTurn || Boolean(state.draftError));
  const retryDrafting = async () => {
    if (blocked || gateLock.busy) return;
    gateLock.busy = true;
    setView((previous) => ({ ...previous, pending: "retry_draft", error: undefined, notice: undefined }));
    try {
      await request("POST", `/api/conversations/${conversation}/messages`, {
        text: text.retryDraftPrompt(plugin),
        requestId: crypto.randomUUID(),
      });
      read.reload();
    } catch (failure) {
      setView((previous) => ({ ...previous, error: failure }));
    } finally {
      gateLock.busy = false;
      setView((previous) => ({ ...previous, pending: undefined }));
    }
  };

  const title = plugin
    ? (state.pluginBase ? text.updating(state.pluginBase.original.name) : state.plugin?.name ?? text.newPlugin)
    : state.mode === "improve" && state.original
      ? text.updating(state.original.name)
      : state.draft?.name ?? text.newAgent;

  const kindLabel = plugin
    ? (state.pluginBase ? text.pluginUpdate : text.newPlugin)
    : state.mode === "improve"
      ? text.updatesAgent
      : (state.draft ? text.newAgent : "");

  return (
    <div className="inline-card forge-card" aria-busy={Boolean(pending || opening.busy)}>
      <div className="inline-card-head">
        <span className="row wrap" style={{ gap: 8, alignItems: "center" }}>
          <span className="inline-card-title">{title}</span>
          {kindLabel ? <span className="badge">{kindLabel}</span> : null}
        </span>
        <span className="row wrap" style={{ gap: 6, alignItems: "center" }}>
          {typeof state.draftRevision === "number" && state.draftRevision > 1 ? <span className="task-rev-pill" title={text.draftRevision(state.draftRevision)}>{text.draftRevision(state.draftRevision)}</span> : null}
          {state.editor ? <span className="task-badge warn">{text.editing}</span> : null}
          {repairing ? (
            <span className="evolution-chip warn" role="status"><Spinner /><span>{text.autoRepairing(state.rounds.smoke)}</span></span>
          ) : repairInterrupted ? (
            <span className="evolution-chip warn" role="status" data-repair-interrupted="true"><Icon name="alert" size={12} /><span>{text.autoRepairInterrupted(state.rounds.smoke)}</span></span>
          ) : state.phase === "smoke" ? (
            <span className="evolution-chip quiet" role="status"><Spinner /><span>{text.verifying(state.rounds.smoke > 0 ? state.rounds.smoke + 1 : 0)}</span></span>
          ) : activelyDrafting ? (
            <span className="evolution-chip quiet" role="status"><Spinner /><span>{state.draft || state.plugin ? text.updatingDraft : text.drafting}</span></span>
          ) : draftNotSavedYet ? (
            <span className="evolution-chip warn" role="status"><Icon name="alert" size={12} /><span>{text.draftNotSaved}</span></span>
          ) : state.phase === "draft" && !state.editor ? (
            <span className="status quiet">{text.waiting}</span>
          ) : state.phase === "ready" ? (
            <span className="evolution-chip good"><Icon name="check" size={12} /><span>{text.ready}</span></span>
          ) : state.phase === "cancelled" ? (
            <span className="status quiet">{text.discarded}</span>
          ) : state.phase === "published" ? (
            <span className="evolution-chip good"><Icon name="check" size={12} /><span>{plugin ? text.installed : text.adopted}</span></span>
          ) : null}
        </span>
      </div>

      {state.editor ? <div className="notice-bar" role="status">{text.editingNotice}</div> : null}
      {read.error ? <div className="stack" style={{ gap: 6 }}><span className="faint">{text.stale}</span><ErrorNote error={read.error} /><button className="button secondary small" onClick={read.reload}>{text.retry}</button></div> : null}

      {isLegacyGated ? (
        <ol className="stepper">
          {legacySteps.map((step, index) => (
            <li key={step.label} className={index < legacyCurrent ? "done" : index === legacyCurrent ? "current" : ""}>
              {step.label}
            </li>
          ))}
        </ol>
      ) : null}

      {state.phase === "brief" ? (
        <div className="stack" style={{ gap: 6 }}>
          {Object.entries(BRIEF).map(([item, label]) => (
            <div key={item} className="row" style={{ alignItems: "baseline" }}>
              <span className="faint forge-brief-label">{label}</span>
              <span>{state.brief[item] ?? <span className="faint">{text.toConfirm}</span>}</span>
            </div>
          ))}
          <div className="row">
            <button className="button small" disabled={blocked || missing.length > 0} onClick={() => gate("confirm")}>
              {text.confirmBrief}
            </button>
            {missing.length && state.rounds.brief >= 4 ? (
              <button className="button secondary small" disabled={blocked} onClick={() => gate("confirm", { anyway: true })}>
                {text.draftAnyway}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {state.phase === "similar" ? (
        <div className="stack" style={{ gap: 6 }}>
          <div className="muted">{plugin ? text.similarPluginsInstalled : text.similarAgentsExist}</div>
          {state.similar?.map((item) => (
            <div key={item.id} className="choice">
              <div className="stack" style={{ gap: 0 }}>
                <span className="list-title">{item.name}</span>
                <span className="faint">{item.summary}</span>
              </div>
              <button className="button secondary small" disabled={blocked} onClick={() => gate("choose", { choice: `improve:${item.id}` })}>
                {plugin ? text.changeIt : text.improveIt}
              </button>
            </div>
          ))}
          <button className="button small" disabled={blocked} style={{ alignSelf: "flex-start" }} onClick={() => gate("choose", { choice: "new" })}>
            {text.createNew}
          </button>
        </div>
      ) : null}

      {/* 1. What evolved / What it does — concise summary right up front */}
      {state.draft && ["draft", "review", "smoke", "ready", "published", "cancelled"].includes(state.phase) ? (
        <div className="stack" style={{ gap: 6 }}>
          <div className="muted" style={{ lineHeight: 1.55 }}>{state.draft.card.summary}</div>
          <div className="forge-role-summary">
            {state.draft.role.owns.length ? (
              <div><span className="faint">{text.owns}</span>{state.draft.role.owns.join(" · ")}</div>
            ) : null}
            {state.mounts?.length ? (
              <div><span className="faint">{state.phase === "published" ? text.publishedMounts : text.proposedMounts}</span>{state.mounts.map((item) => item.kind === "plugin" ? text.pluginMount(item.name) : item.name).join(copy.shared.comma)}</div>
            ) : null}
          </div>
          {state.mode === "improve" && state.original?.instructions && state.original.instructions !== state.draft.instructions ? (
            <div className="stack" style={{ gap: 6 }}>
              <button type="button" className="link-button evolution-compare-btn" style={{ alignSelf: "flex-start" }} aria-expanded={diffOpen} onClick={() => setView((previous) => ({ ...previous, diffOpen: !previous.diffOpen }))}>
                {diffOpen ? text.hideDiff : text.compareDiff} <Icon name="chevron" size={11} />
              </button>
              {diffOpen ? <ProseDiff before={state.original.instructions} after={state.draft.instructions} /> : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {plugin && state.plugin && ["draft", "review", "smoke", "ready", "published", "cancelled"].includes(state.phase) ? (
        <div className="stack" style={{ gap: 6 }}>
          <div className="muted" style={{ lineHeight: 1.55 }}>{state.plugin.description}</div>
          {state.plugin.skills.length || state.plugin.agents.length ? <div className="faint">
            {[state.plugin.skills.length ? text.packagedSkills(state.plugin.skills.length) : "", state.plugin.agents.length ? text.packagedAgents(state.plugin.agents.length) : ""].filter(Boolean).join(" · ")}
          </div> : null}
          {state.plugin.references?.length ? <div className="stack" style={{ gap: 2 }}>
            <span className="faint">{text.existingComponents}</span>
            {state.plugin.references.map(({ ref }) => {
              const [id, version] = ref.split("@");
              const asset = state.candidate?.references?.[id!]?.asset;
              return <div key={ref} title={ref}>{asset?.name ?? id} <span className="faint">· {asset?.kind === "agent" ? copy.shared.agent : copy.shared.skill} · {version?.slice(0, 12)}</span></div>;
            })}
          </div> : null}
          {state.candidate?.impact ? <PluginImpact impact={state.candidate.impact} /> : null}
        </div>
      ) : null}

      {/* 2. Verification & Sandbox Trial Strip */}
      {state.phase === "smoke" || results.length > 0 ? (
        <div className="evolution-evidence">
          <div className="evolution-chips">
            {state.phase === "smoke" ? (
              <span className="evolution-chip quiet">
                <Spinner />
                <span>{text.running(totalTrials)}</span>
              </span>
            ) : passedCount === results.length && results.length > 0 ? (
              <span className="evolution-chip good">
                <Icon name="check" size={12} />
                <span>{text.passedAll(passedCount, results.length)}</span>
              </span>
            ) : results.length > 0 ? (
              <span className="evolution-chip warn">
                <Icon name="alert" size={12} />
                <span>{text.passedSome(passedCount, results.length, repairing)}</span>
              </span>
            ) : null}
            <button type="button" className="link-button evolution-compare-btn" aria-expanded={showTrials} onClick={() => setView((previous) => ({ ...previous, showTrials: !previous.showTrials }))}>
              {showTrials ? text.hideTrials : text.inspectTrials} <Icon name="chevron" size={11} />
            </button>
          </div>
          {!showTrials && results.some((r) => !r.passed) && state.phase !== "smoke" ? (
            <ul className="steps" style={{ marginTop: 4 }}>
              {results.filter((r) => !r.passed).map((result, index) => (
                <li key={index}>
                  <span className="badge bad">{text.needsAttention}</span>
                  <span>{result.subject ? text.subject(result.subject) : ""}{result.reasons}</span>
                </li>
              ))}
            </ul>
          ) : null}
          {showTrials ? <TrialAttempts conversation={conversation} running={state.phase === "smoke"} currentRevision={state.draftRevision} /> : null}
        </div>
      ) : activelyDrafting && !state.draft && !state.plugin ? (
        <div className="faint" role="status">{text.preparing}</div>
      ) : draftNotSavedYet ? (
        <div className="row between wrap" style={{ gap: 8 }} role="status">
          <span className="faint">{state.draftError || text.draftNotSavedHint(plugin)}</span>
          <button type="button" className="button secondary small" disabled={blocked} onClick={() => void retryDrafting()}>
            {text.retry}
          </button>
        </div>
      ) : null}

      {repairInterrupted ? (
        <div className="row between wrap" style={{ gap: 8 }} role="status" data-repair-interrupted-bar="true">
          <span className="faint">{text.autoRepairInterrupted(state.rounds.smoke)}</span>
          <button type="button" className="button secondary small" disabled={blocked} onClick={() => void retryDrafting()}>
            {text.retryRepair}
          </button>
        </div>
      ) : null}

      {/* 3. Collapsible Full Definition & Direct Editor */}
      {(state.draft || (plugin && state.plugin)) && ["draft", "review", "smoke", "ready", "published", "cancelled"].includes(state.phase) ? (
        <details className="more forge-details-disclosure" open={Boolean(state.editor) || inspectOpen} onToggle={(event) => setView((previous) => ({ ...previous, inspectOpen: (event.currentTarget as HTMLDetailsElement).open }))}>
          <summary className="faint">
            {state.draft && ["draft", "review", "ready", "cancelled"].includes(state.phase) ? text.inspectEdit : text.inspectFull}
          </summary>
          <div className="stack" style={{ gap: 10, marginTop: 8 }}>
            {state.draft ? <AgentDefinition name={state.draft.name} content={state.draft} showSummary={false} /> : null}
            {plugin && state.plugin ? <PluginDraftView draft={state.plugin} /> : null}
            {state.draft && ["draft", "review", "ready", "cancelled"].includes(state.phase) ? (
              <DraftEditor conversation={conversation} draft={state.draft} revision={state.revision ?? 0} editor={state.editor ?? null} onChanged={read.reload} />
            ) : null}
            {plugin && state.plugin && ["draft", "review", "ready", "cancelled"].includes(state.phase) ? (
              <div className="faint">{text.tellBuilder}</div>
            ) : null}
          </div>
        </details>
      ) : null}

      {/* Review fallback when manual draft save was used or auto-repair exhausted */}
      {state.phase === "review" ? (
        <div className="stack" style={{ gap: 8 }}>
          <div className="row wrap" style={{ gap: 8 }}>
            <button className="button small" disabled={blocked || Boolean(state.editor)} onClick={() => gate("approve")}>
              {text.runVerification}
            </button>
          </div>
          <div className="row" style={{ gap: 8 }}>
            <input className="input" value={feedback} onChange={(event) => setView((previous) => ({ ...previous, feedback: event.target.value }))} aria-label={text.changesLabel} placeholder={text.changesPlaceholder} />
            <button className="button secondary small" disabled={blocked || Boolean(state.editor) || !feedback.trim()} onClick={() => gate("changes", { feedback })}>
              {text.revise}
            </button>
          </div>
        </div>
      ) : null}

      {/* 4. Primary Action Bar */}
      <div className="row between wrap" style={{ gap: 8, alignItems: "center" }}>
        <div className="row wrap" style={{ gap: 8, alignItems: "center" }}>
          {state.phase === "ready" ? (
            <button className="button small" disabled={blocked || Boolean(state.editor)} onClick={() => gate("publish")}>
              {plugin ? (state.pluginBase ? text.adoptUpdate(state.pluginBase.original.name) : text.adoptInstall) : state.mode === "improve" ? text.adoptUpdate(state.original?.name ?? state.draft?.name ?? text.agentFallback) : text.adopt}
            </button>
          ) : null}
          {state.phase === "published" && state.published && plugin ? (
            <button className="button small" disabled={blocked} onClick={() => openPlugin(state.published!.id)}>
              {text.openInPlugins}
            </button>
          ) : null}
          {state.phase === "published" && state.published && !plugin ? (
            <>
              <button className="button small" disabled={blocked} onClick={talk}>
                {text.talk}
              </button>
              <a className="button secondary small" {...pageLink({ page: "agent", params: { id: state.published.id } })}>
                {copy.shared.openWorkbench}
              </a>
            </>
          ) : null}
          {view.rebase && state.mode === "improve" ? (
            <button className="button secondary small" disabled={blocked} onClick={() => { setView((previous) => ({ ...previous, rebase: false, error: undefined })); void gate("rebase"); }}>
              {text.rebase}
            </button>
          ) : null}
        </div>
        {!settled ? (
          <button className="button quiet small" disabled={blocked} onClick={() => void confirmDialog(text.discardConfirm(plugin)).then((ok) => { if (ok) void gate("cancel"); })}>
            {text.discard}
          </button>
        ) : null}
      </div>

      {state.phase === "cancelled" && state.reason ? <div className="faint">{state.reason}</div> : null}
      {pending ? <span className="faint" role="status">{text.applying}</span> : null}
      {!pending && view.notice ? <div className="faint" role="status">{view.notice}</div> : null}
      <ConversationOpeningFeedback opening={opening} />
      <ErrorNote error={error} />
    </div>
  );
}
