// Plans and work units at a glance (conversation-plans.md): what is being done, who is doing it, whether it goes well and whether it
// needs the user, in icons and faces first and words second; the details one click away. A plan's steps are drawn in
// layers by their dependencies, so steps that run together sit side by side; each step carries the work under it, and
// work an agent handed on hangs below it.

import { Fragment, type ReactNode, useLayoutEffect, useMemo, useRef, useState } from "react";
import { finished, ordered, planState, waitsFor, workKind, workState, type WorkKind, type WorkState } from "../../../src/shared/work-view.ts";
import { call, CHANGED, get, type PlanStep, request, type SubUnit, type Unit } from "../api.ts";
import { pageLink } from "../router.ts";
import { Icon } from "../ui/icons.tsx";
import { ErrorNote, useLoad } from "../ui/kit.tsx";
import { type ConversationPlan, UnitProcess } from "./cards.tsx";
import { Markdown } from "./Markdown.tsx";
import { DecisionCard } from "./Question.tsx";
import { WorkFigure } from "./WorkFigure.tsx";
import { generalWorkLabel, TEMPORARY_HELPER, workAppearance, workFaceGroups } from "./workAppearance.ts";
import { readable } from "../ui/readable.ts";
import { useViewState } from "../ui/viewState.ts";
import { planDisclosureKey, planProgress, planStepState } from "./progress.ts";
import { OutputCard, useConversationOutputs } from "./OutputCard.tsx";
import { type WorkspaceNameCatalog, workspaceNames } from "../ui/names.ts";
import { settledQuestion, teamPurpose } from "./collaboration.ts";
import { endedMark, MARK, type Mark } from "../ui/states.ts";
import { work as copy } from "../i18n/work.ts";
import { common } from "../i18n/common.ts";
import { confirmDialog } from "../ui/ConfirmDialog.tsx";
import { localizeAgentName, localizePlanStepTitle } from "../ui/builtinAgents.ts";

/** Asked to reply where the conversation waits: its question card, or else its message box (§191). */
export const REPLY = "raqs:reply";

/** The same roster identity keeps the same original character in organization, work and the scene. */
export function AgentAvatar({ id, name, size = 22, title }: { id:string;name:string;size?:number;title?:string }) {
  return <span className="avatar character-avatar" style={{width:size,height:size}} title={title??name} aria-label={name}><WorkFigure identity={id} kind="agent" state="done" portrait/></span>;
}

// What the user reads about who did a piece of work: the agent, or the agent whose work it was; never the platform's
// kinds of unit (platform design §43.6). A team is named by what its members do.
const KIND: Record<WorkKind, { icon: string; label: string }> = {
  research: { icon: "flask", label: copy.kinds.study },
  learning: { icon: "spark", label: copy.kinds.learning },
  team: { icon: "team", label: copy.kinds.team },
  agent: { icon: "person", label: copy.kinds.agent },
  general: { icon: "branch", label: TEMPORARY_HELPER },
};

type Worker = { mode: string; name?: string; conversation?: string; studyKind?: string; agent?: { id: string; name: string }; startedBy?: { id: string; name: string }; team?: { kind: string } };

/** Who does a piece of work, in words: the agent it was handed to, or the kind of work and the agent that started it. */
export function workerName(unit: Worker): string {
  const kind = workKind(unit);
  if (kind === "agent" && unit.agent) return localizeAgentName(unit.agent.id, unit.agent.name);
  const by = unit.agent
    ? localizeAgentName(unit.agent.id, unit.agent.name)
    : unit.startedBy
      ? localizeAgentName(unit.startedBy.id, unit.startedBy.name)
      : undefined;
  // A bounded branch retains its starter's context without becoming another roster member.
  if (kind === "general") return by ? copy.who.forStarter(generalWorkLabel(unit.mode), by) : generalWorkLabel(unit.mode);
  const label = kind === "team" ? teamPurpose(unit.team?.kind).label : KIND[kind].label;
  return by ? `${label} · ${by}` : label;
}

/** Who or what does a piece of work: the face of the agent it was handed to, or the kind of work for general work
 * units, studies, learning and teams. */
export function WorkFace({ unit, owner, size = 22 }: { unit: Worker; owner?: string; size?: number }) {
  const kind = workKind(unit);
  if (kind === "agent" && unit.agent) return <AgentAvatar id={unit.agent.id} name={localizeAgentName(unit.agent.id, unit.agent.name)} size={size} />;
  const kindLabel = kind === "team" ? teamPurpose(unit.team?.kind).label : KIND[kind].label;
  const starterName = unit.startedBy ? localizeAgentName(unit.startedBy.id, unit.startedBy.name) : undefined;
  const label = kind === "general" ? starterName ? copy.who.helperFor(generalWorkLabel(unit.mode), starterName) : generalWorkLabel(unit.mode) : starterName ? copy.who.startedBy(kindLabel, starterName) : kindLabel;
  if (unit.conversation && unit.name) return <span className="avatar character-avatar work-character" style={{ width: size, height: size }} title={label} role="img" aria-label={label} data-work-face={`${unit.conversation}/${unit.name}`}><WorkFigure identity={`${unit.conversation}/${unit.name}`} kind={kind} state="done" appearance={workAppearance(owner, unit)} portrait /></span>;
  return (
    <span className={`work-face ${kind}`} style={{ width: size, height: size }} title={label} aria-label={label}>
      <Icon name={KIND[kind].icon} size={Math.round(size * 0.6)} />
    </span>
  );
}

/** A unit's state in the shared words (§140). Partly done stays its own fact: it answered, not all it set out to. */
const STATE: Record<WorkState | "waiting", Mark> = {
  running: MARK.working,
  needs_you: MARK.needs_you,
  paused: MARK.paused,
  done: MARK.done,
  partial: { icon: "check", label: copy.unit.partlyDone, tone: "warn" },
  ended: MARK.stopped,
  waiting: MARK.not_started,
};

/** Where something stands: a pulsing dot while at work, an icon otherwise, with the word beside it unless `bare`. */
/** `plan`: a plan's "waiting" is waiting for results, not a unit queued to start. */
export function StateMark({ state, status, bare = false, plan = false }: { state: WorkState | "waiting"; status?: string; bare?: boolean; plan?: boolean }) {
  const shown = (status && endedMark(status)) || (plan && state === "waiting" ? MARK.waiting_results : STATE[state]);
  return (
    <span className={`state-mark ${shown.tone}`} title={shown.label}>
      {shown.icon ? <Icon name={shown.icon} size={13} /> : <span className="dot live" />}
      {bare ? <span className="sr-only">{shown.label}</span> : <span>{shown.label}</span>}
    </span>
  );
}

/** The controls a running or paused unit offers, its open question, and what it was handed and handed back. */
/** A unit's controls. What the user typed, the step under way and how it went survive leaving the page or moving the
 * conversation into the side panel; a reply or a control runs once at a time, and says when it has gone through. */
export function useUnitControls(unit: Unit, conversation: string) {
  const workKey = `${conversation}/${unit.conversation}`;
  const answerKey = `${workKey}/${unit.question?.id ?? "guide"}`;
  const [input, setInput] = useViewState<{ answer: string; guiding: boolean }>(`work-input:${answerKey}`, () => ({ answer: "", guiding: false }));
  const [action, setAction] = useViewState<{ pending?: string; error?: unknown; answerKey?: string; notice?: string }>(`work-action:${workKey}`, () => ({}));
  const busy = Boolean(action.pending);
  const setAnswer = (answer: string) => setInput((previous) => ({ ...previous, answer }));
  const setGuiding = (guiding: boolean) => setInput((previous) => ({ ...previous, guiding }));
  const send = async (override?: string) => {
    const submitted = override !== undefined ? override : input.answer;
    if (!submitted.trim() || busy) return;
    setAction({ pending: unit.question ? copy.unit.sendingAnswer : copy.unit.sendingGuidance, answerKey });
    try {
      if (unit.question) {
        const receipt = await request<{ sent?: boolean }>("POST", `/api/conversations/${conversation}/work/${unit.name}/send`, { text: submitted, question_id: unit.question.id });
        if (receipt?.sent !== true) throw new Error(copy.unit.answerUnconfirmed);
      } else {
        await request("POST", `/api/conversations/${conversation}/messages`, {
          requestId: crypto.randomUUID(),
          ...(unit.plan && unit.step
            ? { text: submitted, reference: { task: unit.plan, step: unit.step, path: [] } }
            : { text: copy.unit.aboutWork(unit.name, unit.title, submitted), steer: true }),
        });
      }
      setInput((previous) => (previous.answer === submitted ? { answer: "", guiding: false } : previous));
      setAction({ answerKey, notice: unit.question ? copy.unit.answerSent : copy.unit.guidanceSent });
    } catch (failure) {
      setAction({ answerKey, error: failure });
    }
  };
  // Skipping the open question (X1): the platform tells the unit so; the user writes nothing.
  const skip = async () => {
    if (!unit.question || busy) return;
    setAction({ pending: copy.unit.skipping, answerKey });
    try {
      const receipt = await request<{ sent?: boolean }>("POST", `/api/conversations/${conversation}/work/${unit.name}/send`, { skip: true, question_id: unit.question.id });
      if (receipt?.sent !== true) throw new Error(copy.unit.skipUnconfirmed);
      setAction({ answerKey, notice: copy.unit.skipped });
    } catch (failure) {
      setAction({ answerKey, error: failure });
    }
  };
  const control = async (path: "resume" | "stop", body: Record<string, unknown> = {}) => {
    if (busy) return;
    setAction({ pending: path === "resume" ? copy.unit.resuming : body.mode === "pause" ? copy.unit.pausing : copy.unit.ending });
    try {
      const receipt = await request<{ resumed?: boolean; stopped?: string }>("POST", `/api/conversations/${conversation}/work/${unit.name}/${path}`, body);
      if (path === "resume" ? receipt?.resumed !== true : receipt?.stopped !== body.mode) throw new Error(copy.unit.controlUnconfirmed);
      setAction({ notice: path === "resume" ? copy.unit.resumeAccepted : body.mode === "pause" ? copy.unit.pauseAccepted : copy.unit.endAccepted });
    } catch (failure) {
      setAction({ error: failure });
    }
  };
  // An outcome belongs to the reply it came from: a newer question does not show the last one's notice.
  const own = !action.answerKey || action.answerKey === answerKey;
  return { answer: input.answer, setAnswer, guiding: input.guiding, setGuiding, send, skip, control, busy, pending: action.pending, notice: own ? action.notice : undefined, error: own ? action.error : undefined };
}

export function UnitActions({ unit, controls, progress, onProgress }: { unit: Unit; controls: ReturnType<typeof useUnitControls>; progress: boolean; onProgress(): void }) {
  const live = unit.status === "running" || unit.status === "waiting_input";
  const resumable = unit.status === "paused";
  return (
    <div className="row work-actions">
      <button className="button quiet small" aria-expanded={progress} onClick={onProgress}>
        <Icon name="eye" size={13} /> {progress ? copy.unit.hide : copy.unit.view}
      </button>
      {live ? (
        <button className="icon-button small" title={copy.unit.pause} aria-label={copy.unit.pauseWork} disabled={controls.busy} onClick={() => void controls.control("stop", { mode: "pause" })}>
          <Icon name="pause" size={14} />
        </button>
      ) : null}
      {resumable ? (
        <>
          <button className="icon-button small" title={unit.question ? copy.unit.answerToContinue : copy.unit.resume} aria-label={copy.unit.resumeWork} disabled={controls.busy || Boolean(unit.question)} onClick={() => void controls.control("resume")}>
            <Icon name="play" size={14} />
          </button>
          <button className="icon-button small" title={copy.unit.end} aria-label={copy.unit.endWork} disabled={controls.busy} onClick={() => void confirmDialog(copy.unit.endConfirm).then((ok) => { if (ok) void controls.control("stop", { mode: "cancel" }); })}>
            <Icon name="stop" size={14} />
          </button>
        </>
      ) : null}
      {unit.studyId && !live ? (
        <a className="icon-button small" title={copy.openReport} aria-label={copy.openReport} {...pageLink({ page: "study", params: { id: unit.studyId! } })}>
          <Icon name="open" size={14} />
        </a>
      ) : null}
    </div>
  );
}

/** A question the work asked the user, answered in place (§231.6: per-unit free-text guidance removed; use Task Reply). */
export function UnitInput({ unit, controls }: { unit: Unit; controls: ReturnType<typeof useUnitControls> }) {
  const [sendingOption, setSendingOption] = useState<string>();
  if (unit.question) {
    return (
      <DecisionCard
        compact
        fromRunningUnit
        question={unit.question}
        busy={controls.busy}
        sendingOption={sendingOption}
        error={controls.error}
        stepContext={unit.title ? copy.unit.pausedAt(unit.title) : undefined}
        pausedNotice={unit.status === "paused" ? copy.unit.pausedNotice : undefined}
        submitLabel={unit.status === "paused" ? copy.unit.answerResume : copy.unit.answer}
        onSubmit={async (value) => {
          setSendingOption(value);
          try { await controls.send(value); } finally { setSendingOption(undefined); }
        }}
        onSkip={async () => {
          setSendingOption("\u0000skip");
          try { await controls.skip(); } finally { setSendingOption(undefined); }
        }}
      />
    );
  }
  const settled = settledQuestion(unit.decided);
  return settled ? (
    <p className="faint" style={{ marginTop: 6 }}>
      <Icon name="ask" size={13} /> {settled.lead}{common.colon}{settled.question} → <strong>{settled.choice}</strong>{settled.note}
    </p>
  ) : null;
}

/** The workspace's names by id; the read is shared and kept for a minute however many cards ask. */
export function useWorkspaceNames(): Map<string, string> | undefined {
  const overview = useLoad({ ...call<WorkspaceNameCatalog>("workspace.overview"), maxAge: 60_000 }, []).value;
  return useMemo(
    () => overview ? workspaceNames(overview) : undefined,
    [overview],
  );
}

/** What the work was handed and is to hand back; what it handed back is its output (platform design §46). */
export function UnitHandoff({ unit }: { unit: Unit }) {
  const names = useWorkspaceNames();
  return (
    <>
      {unit.brief && (unit.agent || unit.brief.inputs?.length) ? (
        <details className="more">
          <summary>{copy.handoff.title}</summary>
          <dl className="facts compact">
            {unit.agent ? (
              <>
                <dt>{copy.handoff.handedTo}</dt>
                <dd>
                  {unit.agent.helper ? (
                    copy.handoff.pluginAgent(localizeAgentName(unit.agent.id, unit.agent.name))
                  ) : (
                    <a className="link-button" {...pageLink({ page: "agent", params: { id: unit.agent!.id } })}>
                      {localizeAgentName(unit.agent.id, unit.agent.name)}
                    </a>
                  )}
                </dd>
              </>
            ) : null}
            <dt>{copy.handoff.handedOver}</dt>
            <dd className="source-text">{readable([unit.brief.objective, unit.brief.deliverable ? copy.handoff.deliverable(unit.brief.deliverable) : ""].filter(Boolean).join("\n\n"), names)}</dd>
            {unit.brief.skills?.length ? (
              <>
                <dt>{copy.handoff.skills}</dt>
                <dd className="inspector-list">
                  {unit.brief.skills.map((skill) => (
                    <a key={skill.id} className="link-button" title={copy.handoff.skillsNote} {...pageLink({ page: "agents", params: { tab: "skills", skill: skill.id } })}>
                      {skill.name}
                    </a>
                  ))}
                </dd>
              </>
            ) : null}
            {unit.brief.inputs?.length ? (
              <>
                <dt>{copy.handoff.earlier}</dt>
                <dd className="stack" style={{ gap: 4 }}>
                  {unit.brief.inputs.map((input) => (
                    <span key={input.step}>
                      {input.title}
                      {input.status === "partial" ? copy.handoff.inPart : ""}{common.colon}{readable(input.summary, names)}
                    </span>
                  ))}
                </dd>
              </>
            ) : null}
            {unit.handoff?.brief ? (
              <>
                <dt>{copy.handoff.needs}</dt>
                <dd>{unit.handoff.brief}</dd>
              </>
            ) : null}
            {unit.handoff?.returns ? (
              <>
                <dt>{copy.handoff.handsBack}</dt>
                <dd>{unit.handoff.returns}</dd>
              </>
            ) : null}
          </dl>
        </details>
      ) : null}
    </>
  );
}

/** Work a unit handed on, as deep as it went: face, title and state, indented under it. */
export function SubWork({ items, paused = false, owner }: { items: SubUnit[]; paused?: boolean; owner?: string }) {
  const shown = items.filter((item) => !item.member);
  if (!shown.length) return null;
  return (
    <ul className="work-sub">
      {shown.map((item) => (
        <li key={item.name}>
          <div className="work-sub-row">
            <WorkFace unit={item} owner={owner} size={18} />
            <span className="work-sub-title">{item.title}</span>
            <StateMark state={paused && workState(item) === "running" ? "paused" : workState(item)} status={item.status} bare />
            {item.studyId && item.status === "done" ? (
              <a className="icon-button small" title={copy.openReport} aria-label={copy.openReport} {...pageLink({ page: "study", params: { id: item.studyId! } })}>
                <Icon name="open" size={13} />
              </a>
            ) : null}
          </div>
          <SubWork items={item.children} owner={item.conversation} paused={paused || item.status === "paused"} />
        </li>
      ))}
    </ul>
  );
}

/** One work unit: who does it, what it is, where it stands, and its controls. */
export function WorkRow({ unit, conversation, extra }: { unit: Unit; conversation: string; extra?: ReactNode }) {
  const controls = useUnitControls(unit, conversation);
  const [progress, setProgress] = useViewState(`unit-progress:${JSON.stringify([conversation, unit.conversation])}`, () => false);
  const state = workState(unit);
  const steps = unit.plans.flatMap((plan) => plan.steps).filter((step) => step.status !== "dropped");
  const current = steps.find((step) => step.status !== "delivered" && step.status !== "partial");
  return (
    <div className={`work-row ${state}`}>
      <div className="work-row-head">
        <WorkFace unit={unit} owner={conversation} />
        <div className="work-row-text">
          <span className="work-row-title">{unit.title}</span>
          <span className="work-row-who">
            {workerName(unit)}
            {state === "running" && current ? ` · ${localizePlanStepTitle(current)}` : ""}
          </span>
        </div>
        <StateMark state={state} status={unit.status} />
        {unit.status === "paused" && state !== "paused" ? <span className="faint">{common.states.paused}</span> : null}
        <UnitActions unit={unit} controls={controls} progress={progress} onProgress={() => setProgress(!progress)} />
      </div>
      <UnitInput unit={unit} controls={controls} />
      {progress ? <UnitProcess id={unit.conversation} status={unit.status} /> : null}
      {extra}
      {/* A finished unit whose receipt nobody submitted stays a work card: its answer is process, folded (§58.6). */}
      {unit.status === "done" && unit.summary ? (
        <details className="more">
          <summary>{copy.unit.itsAnswer}</summary>
          <Markdown text={unit.summary} />
        </details>
      ) : null}
      <UnitHandoff unit={unit} />
      <SubWork items={unit.children ?? []} owner={unit.conversation} />
      {controls.pending || controls.notice ? <div className="faint" role="status">{controls.pending ?? controls.notice}</div> : null}
      {controls.error ? <div className="stack" role="alert"><span className="faint">{copy.unit.actionUnconfirmed}</span><div><button className="button secondary small" onClick={() => window.dispatchEvent(new Event(CHANGED))}>{copy.refreshStatus}</button></div><details className="more"><summary>{copy.errorDetails}</summary><ErrorNote error={controls.error} /></details></div> : null}
    </div>
  );
}

/** One segment per step, coloured by where the step stands. */
export function Segments({ steps, current, paused = false, ended = false }: { steps: { id: string; title: string; status: string }[]; current?: { id: string; state: WorkState }; paused?: boolean; ended?: boolean }) {
  return (
    <span className="plan-segments" aria-hidden="true">
      {steps.map((step) => {
        const shown = planStepState(step, current, paused, ended);
        return <span key={step.id} className={`plan-segment ${shown}`} title={copy.unit.stepState(localizePlanStepTitle(step), STATE[shown].label)} />;
      })}
    </span>
  );
}

/** Known temporary executions keep separate portraits; named-agent repetition retains its actual work count. */
export function Faces({ units, owner }: { units: Worker[]; owner?: string }) {
  const groups = workFaceGroups(units), remaining = groups.slice(5).reduce((sum, item) => sum + item.count, 0);
  return (
    <span className="face-stack">
      {groups.slice(0, 5).map(({ key, unit, count }) => (
        <span key={key} className="face-stack-item">
          <WorkFace unit={unit} owner={owner} size={20} />
          {count > 1 ? <span className="face-copies">×{count}</span> : null}
        </span>
      ))}
      {remaining ? <span className="face-more" title={copy.who.moreUnits(remaining)} aria-label={copy.who.moreUnits(remaining)}>+{remaining}</span> : null}
    </span>
  );
}

/** One plan the assistant coordinates: its goal, its steps in layers, the work under each step, and its controls. A
 * cancelled plan stays as what happened, without controls (§228). */
export type PlanControlReceipt = ConversationPlan;

/** `asked`: the conversation's own open question (§191); only it, a unit's question or a blocked step make a plan wait for the user. */
export function PlanCard({ plan, units, conversation, agentBusy, asked = false, stale = false, onChange, onRefresh }: { plan: ConversationPlan; units: Unit[]; conversation: string; agentBusy: boolean; asked?: boolean; stale?: boolean; onChange(plan: PlanControlReceipt): void; onRefresh(): void }) {
  const steps = plan.steps.filter((step) => step.status !== "dropped");
  const cancelled = plan.state === "cancelled";
  const found = planState(steps, units, agentBusy ? "working" : "idle", asked);
  const projected: Record<NonNullable<ConversationPlan["task_status"]>, WorkState> = {
    cancelled: "ended", paused: "paused", completed: "done", completed_with_limits: "partial",
    planned: "waiting", awaiting_acceptance: "waiting", blocked: "waiting", needs_you: "needs_you", working: "running",
  };
  const state: WorkState = cancelled ? "ended" : plan.state === "paused" ? "paused" : plan.task_status ? projected[plan.task_status] : found === "idle" ? "running" : found;
  const key = planDisclosureKey(conversation, plan.id);
  const [open, setOpen] = useViewState(key, () => false);
  const [action, setAction] = useViewState<{ pending?: string; notice?: string; error?: unknown }>(`${key}:action`, () => ({}));
  const lock = useMemo(() => ({ pending: false }), [key]);
  const control = async (kind: "pause" | "resume" | "cancel") => {
    if (lock.pending || action.pending || stale) return;
    if (kind === "cancel" && !(await confirmDialog(copy.plan.cancelConfirm(plan.goal)))) return;
    lock.pending = true;
    setAction({ pending: kind === "pause" ? copy.plan.pausing : kind === "resume" ? copy.plan.resuming : copy.plan.cancelling });
    try {
      const receipt = await request<PlanControlReceipt>("POST", `/api/conversations/${conversation}/plans/${plan.id}`, { action: kind });
      if (receipt?.id !== plan.id) throw new Error(copy.plan.otherPlan);
      if (receipt.state !== (kind === "pause" ? "paused" : kind === "resume" ? "active" : "cancelled")) throw new Error(copy.plan.unconfirmed);
      onChange(receipt);
      setAction({ notice: receipt.state === "paused" ? copy.plan.paused : receipt.state === "cancelled" ? copy.plan.cancelled : copy.plan.resumed });
    } catch (error) {
      setAction({ error });
    } finally {
      lock.pending = false;
    }
  };
  // A step delivered only in part is not counted as done; the summary names it.
  const progress = planProgress(steps, cancelled);
  // The step the plan stands at: the first unfinished one with nothing left to wait for. When the plan waits for the
  // user and no work asked them anything, this is the step their reply unblocks.
  const current = cancelled ? undefined : steps.find((step) => !finished(step.status) && waitsFor(step, steps).length === 0);
  const userTurn = state === "needs_you" && !units.some((unit) => workState(unit) === "needs_you");
  const questions = units.filter((unit) => unit.question && workState(unit) === "needs_you");
  const delivered = plan.acceptance?.delivery;
  const deliveryHref = delivered?.kind === "output"
    ? `/artifacts/${delivered.output}?publication=${delivered.publication}`
    : delivered?.kind === "answer" ? `/c/${conversation}?at=${delivered.entry}` : undefined;
  const workers = [...new Set(units.map(workerName))];
  return (
    <div className={`work-card plan-card ${state}`} data-plan={plan.id}>
      <button type="button" className="work-card-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="plan-identity"><Icon name="plan" size={18} /></span>
        <span className="plan-card-summary">
          <span className="work-card-goal">{plan.goal}</span>
          <span className="plan-card-meta">{plan.task_status === "awaiting_acceptance" ? <span>{copy.plan.awaitingAcceptance}</span> : plan.task_status === "completed_with_limits" ? <span>{copy.plan.completedWithLimits}</span> : <StateMark state={state} plan />}<span>{progress.summary}</span></span>
        </span>
        <Faces units={units} owner={conversation} />
        {steps.length <= 8 ? <Segments steps={steps} paused={plan.state === "paused"} ended={cancelled} {...(current && !finished(current.status) ? { current: { id: current.id, state: userTurn ? "needs_you" : "running" } } : {})} /> : null}
        <Icon name="chevron" size={12} />
      </button>
      {deliveryHref ? <div className="plan-current"><a className="link-button" href={deliveryHref}>{copy.plan.openDelivery}</a></div> : null}
      {workers.length ? <div className="plan-workers">{workers.join(copy.who.listSeparator)}</div> : null}
      {current ? <div className="plan-current"><span>{copy.stepNumber(steps.indexOf(current) + 1)}</span><span>{localizePlanStepTitle(current)}</span></div> : null}
      {action.pending || action.notice ? <div className="plan-action-feedback" role="status">{action.pending ?? action.notice}</div> : null}
      {action.error ? <div className="plan-action-error"><span>{copy.plan.controlUnconfirmed}</span><ErrorNote error={action.error} /><button className="button secondary small" onClick={onRefresh}>{copy.refreshStatus}</button></div> : null}
      {open && state !== "done" && !cancelled ? (
        <div className="row plan-controls">
          {plan.state === "paused" ? (
              <button className="button quiet small" aria-label={copy.plan.resumeLabel(plan.goal)} disabled={!!action.pending || stale} onClick={() => void control("resume")}>
              <Icon name="play" size={13} /> {copy.plan.resume}
            </button>
          ) : (
            <button className="button quiet small" aria-label={copy.plan.pauseLabel(plan.goal)} disabled={!!action.pending || stale} onClick={() => void control("pause")}>
              <Icon name="pause" size={13} /> {copy.plan.pause}
            </button>
          )}
          <button className="button quiet small" aria-label={copy.plan.cancelLabel(plan.goal)} disabled={!!action.pending || stale} onClick={() => void control("cancel")}>
            <Icon name="stop" size={13} /> {copy.plan.cancel}
          </button>
        </div>
      ) : null}
      {userTurn ? (
        <button type="button" className="work-card-waiting" onClick={() => window.dispatchEvent(new Event(REPLY))} title={copy.plan.goToQuestion}>
          <Icon name="ask" size={14} /> {copy.plan.waitingReply} <span className="work-card-waiting-go">{copy.plan.reply} <Icon name="arrow" size={12} /></span>
        </button>
      ) : null}
      {!open && questions.length ? <div className="plan-questions">{questions.map((unit) => <div key={unit.name} data-unit={unit.name}><WorkRow unit={unit} conversation={conversation} /></div>)}</div> : null}
      {open ? <PlanGraph plan={plan.id} steps={steps} units={units} conversation={conversation} current={current?.id} userTurn={userTurn} paused={plan.state === "paused"} ended={cancelled} /> : null}
    </div>
  );
}

/** The plan as its graph (platform design §33): steps that can run together side by side in one row, each step under
 * the steps it waits for, and a line from each step to every step that waits for it, so splits and merges read at a
 * glance. Lines are drawn from where the steps actually are, so rows that wrap or steps that open stay joined. */
export function PlanGraph({ plan, steps, units, conversation, current, userTurn, paused, ended = false, readOnly = false, renderStep, transfers = [] }: { plan: string; steps: PlanStep[]; units: Unit[]; conversation: string; current?: string | undefined; userTurn: boolean; paused: boolean; ended?: boolean; readOnly?: boolean; renderStep?: (step: PlanStep, number: number, state: WorkState | "waiting", after: number[]) => ReactNode; transfers?: readonly string[] }) {
  const box = useRef<HTMLDivElement>(null);
  const graph = useMemo(() => ordered(steps), [steps]);
  const number = useMemo(() => new Map(steps.map((step, index) => [step.id, index + 1])), [steps]);
  const [lines, setLines] = useState<{ key: string; d: string; tone: string }[]>([]);
  const shownOf = (step: PlanStep) => planStepState(step, current ? { id: current, state: userTurn ? "needs_you" : "running" } : undefined, paused, ended);
  const tones = steps.map((step) => `${step.id}:${shownOf(step)}`).join("|");
  const shape = plan + ":" + graph.layers.map((layer) => layer.map((step) => step.id).join(",")).join("/") + ":" + graph.edges.map(({ from, to }) => `${from}>${to}`).join(",") + "#" + units.map((unit) => `${unit.name}:${unit.step ?? ""}:${unit.status}`).join(",");
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    const measure = () => {
      const origin = element.getBoundingClientRect();
      const at = new Map([...element.querySelectorAll<HTMLElement>("[data-step]")].map((node) => [node.dataset.step!, node.getBoundingClientRect()]));
      const tone = new Map(steps.map((step) => [step.id, shownOf(step)]));
      const next = graph.edges.flatMap(({ from, to }) => {
        const a = at.get(from);
        const b = at.get(to);
        if (!a || !b) return [];
        const x1 = a.left + a.width / 2 - origin.left;
        const y1 = a.bottom - origin.top;
        const x2 = b.left + b.width / 2 - origin.left;
        const y2 = b.top - origin.top;
        const bend = Math.max(10, (y2 - y1) / 2);
        const into = tone.get(to);
        return [{ key: `${from}>${to}`, d: `M ${x1} ${y1} C ${x1} ${y1 + bend}, ${x2} ${y2 - bend}, ${x2} ${y2}`, tone: into === "done" || into === "partial" ? "done" : into === "running" || into === "needs_you" ? "active" : "waiting" }];
      });
      setLines((before) => (JSON.stringify(before) === JSON.stringify(next) ? before : next));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    for (const step of element.querySelectorAll<HTMLElement>("[data-step]")) observer.observe(step);
    return () => observer.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shape, tones]);
  const after = (step: PlanStep) => (step.dependsOn ?? []).map((id) => number.get(id)).filter((value): value is number => value !== undefined);
  return (
    <div ref={box} className="plan-graph" role="list" aria-label={copy.plan.steps}>
      <svg className="plan-lines" aria-hidden="true">
        {lines.map((line) => (
          <Fragment key={line.key}><path d={line.d} className={`${line.tone}${transfers.includes(line.key) ? " arrived" : ""}`} />
          {transfers.includes(line.key)?<g className="plan-material" style={{offsetPath:`path("${line.d}")`,offsetRotate:"0deg"}}><rect x="-8" y="-10" width="16" height="20" rx="3"/><path d="M-4-4h6M-4 0h8M-4 4h5"/></g>:null}</Fragment>
        ))}
      </svg>
      {graph.layers.map((layer, depth) => (
        <div key={depth} className="plan-row">
          {layer.map((step) => (
              renderStep ? <div key={step.id} className="crew-step" data-step={step.id} role="listitem">{renderStep(step,number.get(step.id)!,shownOf(step),after(step))}</div> : <PlanNode key={step.id} plan={plan} step={step} number={number.get(step.id)!} shown={shownOf(step)} after={after(step)} units={units.filter((unit) => unit.step === step.id)} conversation={conversation} readOnly={readOnly} />
          ))}
        </div>
      ))}
    </div>
  );
}

/** Work under a plan's step: its row while it runs, its result once it delivered (platform design §46.5). */
function StepWork({ unit, conversation }: { unit: Unit; conversation: string }) {
  const output = useConversationOutputs().byUnit.get(unit.name);
  if (unit.status === "done" && output) return <OutputCard output={output} unit={unit} compact />;
  return (
    <div data-unit={unit.name}>
      <WorkRow unit={unit} conversation={conversation} />
    </div>
  );
}

/** One step of the plan: its number, title and state, who works on it, and that work when opened. */
function PlanNode({ plan, step, number, shown, after, units, conversation, readOnly = false }: { plan: string; step: PlanStep; number: number; shown: WorkState | "waiting"; after: number[]; units: Unit[]; conversation: string; readOnly?: boolean }) {
  const delivery = useConversationOutputs().all.find((output) => !readOnly && output.state === "current" && !output.source.unit && output.source.plan === plan && output.source.step === step.id);
  const urgent = units.some((unit) => workState(unit) === "needs_you");
  const [open, setOpen] = useViewState(planDisclosureKey(conversation, plan, step.id), () => urgent || shown === "running" || shown === "needs_you");
  const localizedTitle = localizePlanStepTitle(step);
  const label = `${copy.step.label(number, localizedTitle, STATE[shown].label)}${after.length ? copy.step.afterInline(after.length, after.join(copy.step.and)) : ""}`;
  return (
    <div className={`plan-node ${shown}${open ? " open" : ""}`} data-step={step.id} role="listitem" aria-label={label}>
      <div className="plan-node-head">
        <span className={`plan-step-index ${shown}`}>{shown === "done" ? <Icon name="check" size={11} /> : number}</span>
        <span className="plan-node-title">
          {localizedTitle}
          {shown === "needs_you" ? <span className="plan-node-turn"> · {common.states.needsYou}</span> : null}
        </span>
        {readOnly ? step.status === "stale" ? <span className="faint">{common.states.needsRedoing}</span> : <StateMark state={shown} /> : shown === "running" && !units.length ? <StateMark state="running" bare /> : null}
        {units.length || delivery ? (
          <button type="button" className="plan-node-work" aria-expanded={open} aria-label={copy.step[open ? "hide" : "show"](units.length && delivery ? copy.step.workAndResult : delivery ? copy.step.result : copy.step.work, number)} onClick={() => setOpen(!open)} title={open ? copy.step.hideDetails : copy.step.showDetails}>
            {units.length ? <Faces units={units} owner={conversation} /> : null}
            {delivery ? <Icon name="file" size={13} /> : null}
            <Icon name="chevron" size={11} />
          </button>
        ) : null}
      </div>
      {readOnly ? after.length ? <div className="faint">{copy.step.after(after.length, after.join(copy.step.and))}</div> : null : step.assignee || step.deliverable ? <StepDecision step={step} plan={plan} conversation={conversation} /> : null}
      {open ? units.map((unit) => <StepWork key={unit.name} unit={unit} conversation={conversation} />) : null}
      {open && delivery ? <div className="plan-step-delivery"><span className="faint">{copy.step.delivery}</span><OutputCard output={delivery} compact /></div> : null}
    </div>
  );
}

/** Who a step is for and what it hands back, as its plan decided (platform design §49). */
function StepDecision({ step, plan, conversation }: { step: PlanStep; plan: string; conversation: string }) {
  const [open, setOpen] = useViewState(`${planDisclosureKey(conversation, plan, step.id)}:assignment`, () => false);
  const roster = useLoad(get<{ agents: { id: string; name: string }[] }>("/api/agents"), []);
  const who = step.assignee;
  const doer = !who
    ? ""
    : who.kind === "agent"
      ? (roster.value?.agents.find((agent) => agent.id === who.agent)?.name ?? "")
      : who.kind === "team"
        ? copy.step.team
        : who.kind === "study"
          ? copy.step.study
          : who.kind === "general"
            ? copy.step.unit
            : copy.step.assistant;
  const text = [doer, step.deliverable ? copy.step.handsBack(`${step.deliverable.charAt(0).toLowerCase()}${step.deliverable.slice(1)}`) : ""].filter(Boolean).join(" · ");
  const shown = text.charAt(0).toUpperCase() + text.slice(1);
  // Three lines on the graph; the complete assignment is reachable by both pointer and keyboard.
  return text ? <button type="button" className={`plan-node-decision faint${open ? " expanded" : ""}`} aria-expanded={open} title={open ? copy.step.collapse : copy.step.readFull} onClick={() => setOpen(!open)}><span>{shown}</span><Icon name="chevron" size={11} /></button> : null;
}
