// Single live Task card in a conversation (§231.8), earlier-turn one-line anchor, revision line, and active Tasks strip.

import { type MouseEvent, useMemo, useState } from "react";
import type { TaskStatus } from "../../../src/shared/task.ts";
import { finished, waitsFor } from "../../../src/shared/work-view.ts";
import { CHANGED, get, request, type Unit } from "../api.ts";
import { navigatePath, taskLink, taskUrl } from "../router.ts";
import { Icon } from "../ui/icons.tsx";
import { Details, ErrorNote, Spinner, useLoad } from "../ui/kit.tsx";
import { localizeAgentDisplayName, localizePlanStepTitle } from "../ui/builtinAgents.ts";
import { wave3 } from "../i18n/wave3.ts";
import { LiveClock } from "../ui/ElapsedSince.tsx";
import { useViewState } from "../ui/viewState.ts";
import type { ConversationOutput } from "../ui/outputs.tsx";
import { Markdown } from "./Markdown.tsx";
import { DecisionCard, type PendingQuestion } from "./Question.tsx";
import { Faces, useUnitControls, WorkFace, workerName } from "./Work.tsx";
import {
  artifactPresentation,
  type ConversationUsage,
  emitTaskReply,
  estimateWorkedMs,
  extractPlanProtocolChecklist,
  formatDuration,
  formatPlanConcern,
  formatTokens,
  humanAdvisoryUnavailableReason,
  humanUnitStatus,
  isPlanAwaitingConfirmation,
  measurableStepProgress,
  NODE_TONE_LABEL,
  nodeToneOf,
  orderedSteps,
  type PlanReviewBlocker,
  reviewBlockerPresentation,
  skippedSteps,
  statusOfTask,
  TASK_STATUS_META,
  type TaskArtifactItem,
  taskArtifacts,
  taskHasReviewHold,
  type TaskRecord,
  type TaskStep,
  taskTokenTotals,
  unitTokenTotals,
} from "./taskModel.ts";
import "./task.css";
import { tasks as copy } from "../i18n/tasks.ts";

/** Dotted turning ring (1.2s per turn, §231.8.1) shown ONLY when work is genuinely running. */
export function RunningRing({ size = 14 }: { size?: number }) {
  return (
    <svg className="task-ring" width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.75" strokeDasharray="2.6 2.8" strokeLinecap="round" />
    </svg>
  );
}

/** Semantic 8-state Task badge (§231.7 & §231.8.1), plus explicit awaiting-confirmation label (RAQS-U07). */
export function TaskStatusBadge({ status, compact = false, awaitingConfirmation = false }: { status: TaskStatus; compact?: boolean; awaitingConfirmation?: boolean }) {
  if (awaitingConfirmation) {
    return (
      <span className="task-badge warn" title={copy.status.awaitingConfirmation} data-task-status="awaiting_confirmation">
        <Icon name="clock" size={12} />
        <span>{compact ? copy.status.awaitingConfirmationShort : copy.status.awaitingConfirmation}</span>
      </span>
    );
  }
  const meta = TASK_STATUS_META[status];
  const icon =
    status === "working" ? null
    : status === "planned" || status === "awaiting_acceptance" ? "clock"
    : status === "needs_you" ? "alert"
    : status === "blocked" ? "alert"
    : status === "paused" ? "pause"
    : status === "completed" || status === "completed_with_limits" ? "check"
    : "stop";
  return (
    <span className={`task-badge ${meta.tone}`} title={meta.label} data-task-status={status}>
      {status === "working" ? <RunningRing size={13} /> : icon ? <Icon name={icon} size={12} /> : null}
      <span>{compact ? meta.short : meta.label}</span>
    </span>
  );
}

/** Authoritative Quant IC governance panel (cohortGates, independent attestations, blind drafts) shared by TaskCard & TaskPage (W3-Q-P1-05). */
export function QuantICGovernancePanel({ task }: { task: TaskRecord }) {
  const gates = Object.values(task.cohortGates ?? {});
  const attestations = task.steps.flatMap((s) => (s.attestations ?? []).map((att) => ({ step: localizePlanStepTitle(s) || s.id, ...att })));
  const drafts = task.steps.flatMap((s) => (s.blindDrafts ?? []).map((d) => ({ step: localizePlanStepTitle(s) || s.id, ...d })));
  if (!gates.length && !attestations.length && !drafts.length) return null;
  return (
    <div className="stack" style={{ gap: 6, margin: "8px 0", padding: "8px 10px", border: "1px solid var(--line)", borderRadius: 6 }} data-quant-ic-governance="true">
      <strong style={{ fontSize: "0.78125rem" }}>{wave3.task.quantIcPanelTitle}</strong>
      {gates.map((gate, idx) => (
        <div key={gate.candidateStep ?? idx} className="row wrap" style={{ gap: 6, alignItems: "center", fontSize: "0.75rem" }}>
          <span className={`badge ${gate.admitted ? "good" : "warn"}`}>
            {gate.admitted ? wave3.task.cohortGateAdmitted : wave3.task.cohortGateBlocked}
          </span>
          {gate.winner ? <span>{gate.winner}</span> : null}
          {gate.reasons?.length ? <span className="faint">{gate.reasons.map(wave3.task.formatGateReason).join(" · ")}</span> : null}
        </div>
      ))}
      {attestations.length > 0 ? (
        <div className="row wrap" style={{ gap: 6, alignItems: "center", fontSize: "0.75rem" }}>
          <span className="faint">{wave3.task.attestationsLabel}:</span>
          {attestations.map((att, idx) => (
            <span key={`${att.reviewer}-${idx}`} className={`badge ${att.state === "approved" ? "good" : "warn"}`}>
              {localizeAgentDisplayName(att.reviewer)} · {wave3.task.attestationState(att.state)}
            </span>
          ))}
        </div>
      ) : null}
      {drafts.length > 0 ? (
        <div className="row wrap" style={{ gap: 6, alignItems: "center", fontSize: "0.75rem" }}>
          <span className="faint">{wave3.task.blindDraftsLabel}:</span>
          {drafts.map((d, idx) => (
            <span key={`${d.reviewer}-${idx}`} className="badge">
              {localizeAgentDisplayName(d.reviewer)}{Boolean(d.revealedAt ?? d.revealed) ? " ✓" : ""}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** Authoritative mandatory-review / advisor-concern hold notice consumed directly from Plan facts (CX-RA-09). */
export function ReviewBlockerNotice({
  task,
  steps,
  compact = false,
  onInspectStep,
}: {
  task: TaskRecord;
  steps: readonly TaskStep[];
  compact?: boolean;
  onInspectStep?(stepId: string): void;
}) {
  const rb = copy.reviewBlocker;
  const blocker = task.review_blocker;
  const concerns = task.reviewConcerns ?? [];
  const advisoryUnavailable = !compact && task.reviewStatus?.state === "unavailable" && !blocker;
  if (!blocker && !concerns.length && !advisoryUnavailable) return null;

  const pres = blocker ? reviewBlockerPresentation(blocker, steps) : undefined;
  const kept = orderedSteps(steps);
  const unavailableReasonText =
    task.reviewStatus?.state === "unavailable" ? humanAdvisoryUnavailableReason(task.reviewStatus.reason) : undefined;

  return (
    <div className="task-review-blocker-stack" onClick={(e) => e.stopPropagation()}>
      {pres ? (
        <div
          className={`task-review-blocker ${pres.state}${compact ? " compact" : ""}`}
          role="status"
          data-review-blocker-state={pres.state}
          data-review-blocker-scope={pres.scope}
        >
          <div className="task-review-blocker-head">
            <span className="task-review-blocker-title">
              <Icon name={pres.state === "pending" ? "clock" : "alert"} size={13} />
              <strong>{pres.title}</strong>
            </span>
            <span className="task-review-blocker-pills">
              <span className={`task-review-pill ${pres.state}`}>{pres.badge}</span>
              {pres.noUserActionLabel ? (
                <span className="task-review-pill neutral">{pres.noUserActionLabel}</span>
              ) : null}
            </span>
          </div>
          <div className="task-review-blocker-meta">
            <span className="task-review-meta-chip">{pres.reviewerLabel}</span>
            <span className="task-review-meta-chip">{pres.scopeLabel}</span>
            {!compact ? <span className="task-review-meta-chip">{pres.handledByLabel}</span> : null}
            {!compact && pres.stepId && onInspectStep ? (
              <button
                type="button"
                className="link-button task-review-jump"
                onClick={() => onInspectStep(pres.stepId!)}
              >
                {rb.inspectStep} →
              </button>
            ) : null}
          </div>
          {pres.reason ? (
            <div className="task-review-blocker-reason">
              <span className="task-review-field-label">{rb.reasonLabel}{copy.page.leadColon}</span>{pres.reason}
            </div>
          ) : null}
          <div className="task-review-blocker-next">
            <span className="task-review-field-label">{rb.nextLabel}{copy.page.leadColon}</span>{pres.nextAction}
          </div>
        </div>
      ) : null}

      {concerns.length > 0 ? (() => {
        const formatted = concerns.map((c) => formatPlanConcern(c, kept));
        const autoRevised = formatted.filter((item) => item.bucket === "auto_revised");
        const userDecision = formatted.filter((item) => item.bucket === "user_decision");
        const shownAuto = compact ? autoRevised.slice(0, 2) : autoRevised;
        const shownUser = compact ? userDecision.slice(0, 2) : userDecision;
        return (
          <div
            className={`task-review-blocker concerns${compact ? " compact" : ""}`}
            role="status"
            data-review-concerns={concerns.length}
          >
            <div className="task-review-blocker-head">
              <span className="task-review-blocker-title">
                <Icon name="alert" size={13} />
                <strong>{rb.concernsTitle(concerns.length)}</strong>
              </span>
              <span className="task-review-blocker-pills">
                <span className="task-review-pill concerns">{rb.advisorBadge}</span>
              </span>
            </div>
            {shownAuto.length > 0 ? (
              <div className="stack" style={{ gap: 4 }}>
                <span className="task-review-field-label">{rb.autoRevisedHeading}</span>
                <ul className="task-review-concerns-list">
                  {shownAuto.map((item, index) => (
                    <li key={`auto-${index}`}>
                      <span>{item.summary}</span>
                      {item.affectedStepLabels.length > 0 ? (
                        <span className="faint"> ({item.affectedStepLabels.join(copy.shared.list)})</span>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {shownUser.length > 0 ? (
              <div className="stack" style={{ gap: 4 }}>
                <span className="task-review-field-label">{rb.userDecisionHeading}</span>
                <ul className="task-review-concerns-list">
                  {shownUser.map((item, index) => (
                    <li key={`user-${index}`}>
                      <span>{item.summary}</span>
                      {item.affectedStepLabels.length > 0 ? (
                        <span className="faint"> ({item.affectedStepLabels.join(copy.shared.list)})</span>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            <Details title={rb.technicalDetails}>
              <ul className="task-review-concerns-list faint" style={{ fontSize: "0.75rem" }}>
                {concerns.map((concern, index) => (
                  <li key={`raw-${index}`}>
                    <code>{concern.text}</code>
                    {concern.steps.length > 0 ? <span> [{concern.steps.join(", ")}]</span> : null}
                    {concern.missingTargets && concern.missingTargets.length > 0 ? (
                      <span> ({rb.missingTargetsLabel}{copy.page.leadColon}{concern.missingTargets.join(", ")})</span>
                    ) : null}
                  </li>
                ))}
              </ul>
            </Details>
            {!compact ? <div className="task-review-blocker-next">{rb.concernsHint}</div> : null}
          </div>
        );
      })() : null}

      {advisoryUnavailable ? (
        <div className="task-review-advisory-note" role="note" data-advisory-review="unavailable">
          <Icon name="clock" size={12} />
          <span>{rb.advisoryUnavailable(unavailableReasonText)}</span>
        </div>
      ) : null}
    </div>
  );
}

/** Segmented step progress bar (§231.7): one segment per kept step, colored by state, with measurable in-step fill only. */
export function TaskSegments({
  steps,
  units,
  taskStatus,
  reviewBlocker,
}: {
  steps: readonly TaskStep[];
  units: readonly Unit[];
  taskStatus: TaskStatus;
  reviewBlocker?: PlanReviewBlocker;
}) {
  const kept = orderedSteps(steps);
  if (!kept.length) return null;
  return (
    <div className="task-seg-bar" role="presentation">
      {kept.map((step) => {
        const stepUnits = units.filter((u) => u.step === step.id);
        const tone = nodeToneOf(step, stepUnits, taskStatus, reviewBlocker);
        const measurable = tone === "working" ? measurableStepProgress(stepUnits.at(-1)) : undefined;
        const pct = measurable && measurable.total > 0 ? Math.min(100, Math.max(8, Math.round((measurable.current / measurable.total) * 100))) : undefined;
        return (
          <span key={step.id} className={`task-seg ${tone}${tone === "working" && pct === undefined ? " striped" : ""}`} title={`${localizePlanStepTitle(step)}: ${NODE_TONE_LABEL[tone]}${measurable ? ` (${measurable.label})` : ""}`}>
            {pct !== undefined ? <span className="task-seg-fill" style={{ width: `${pct}%` }} /> : null}
          </span>
        );
      })}
    </div>
  );
}

/** Inline Question panel inside a TaskCard (Lane 1 deterministic answer/skip), backed by unified DecisionCard. */
function InlineTaskQuestion({ unit, conversation, onDone }: { unit: Unit; conversation: string; onDone(): void }) {
  const controls = useUnitControls(unit, conversation);
  const [sendingOption, setSendingOption] = useState<string>();
  if (!unit.question) return null;
  const submit = async (value: string) => {
    setSendingOption(value);
    try {
      await controls.send(value);
      onDone();
    } finally {
      setSendingOption(undefined);
    }
  };
  const skip = async () => {
    setSendingOption("\u0000skip");
    try {
      await controls.skip();
      onDone();
    } finally {
      setSendingOption(undefined);
    }
  };
  return (
    <DecisionCard
      compact
      fromRunningUnit
      question={unit.question}
      busy={controls.busy}
      sendingOption={sendingOption}
      error={controls.error}
      stepContext={unit.title ? copy.shared.pausedStep(unit.title) : undefined}
      pausedNotice={unit.status === "paused" ? copy.shared.pausedOnReply : undefined}
      submitLabel={unit.status === "paused" ? copy.shared.answerResume : copy.shared.answer}
      onSubmit={submit}
      onSkip={skip}
    />
  );
}

/** True when a top-level coordinator question belongs to (or scopes to) this Task and is still unanswered. */
export function matchingTaskQuestion(question: PendingQuestion | null | undefined, taskId: string): PendingQuestion | undefined {
  if (!question || question.answered) return undefined;
  if (question.plan && question.plan !== taskId) return undefined;
  return question;
}

/** Inline Coordinator-level Question panel (approval / issue.hold / plan decision) usable in both TaskCard and TaskPage. */
export function InlineCoordinatorQuestion({
  question,
  conversation,
  stepContext,
  onDone,
}: {
  question: PendingQuestion;
  conversation: string;
  stepContext?: string;
  onDone(): void;
}) {
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<unknown>();

  const submit = async (text: string, skip = false) => {
    const trimmed = text.trim();
    if (!skip && !trimmed) return;
    if (busy) return;
    setBusy(skip ? "\u0000skip" : trimmed);
    setError(undefined);
    try {
      await request(
        "POST",
        `/api/conversations/${conversation}/messages`,
        skip
          ? { skip: true, question_id: question.id, requestId: crypto.randomUUID() }
          : { text: trimmed, question_id: question.id, requestId: crypto.randomUUID() },
      );
      window.dispatchEvent(new Event(CHANGED));
      onDone();
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <DecisionCard
      compact
      question={question}
      busy={Boolean(busy)}
      sendingOption={busy}
      error={error}
      stepContext={stepContext}
      submitLabel={copy.shared.answer}
      dataAttr={{ "data-coordinator-question": question.id }}
      onSubmit={(text) => submit(text, false)}
      onSkip={() => submit("", true)}
    />
  );
}

/** Single live Task card in the conversation timeline (§231.8). */
export function TaskCard({
  task,
  units,
  outputs,
  conversation,
  conversationQuestion,
  onOpenFile,
  onLocateEntry,
  onRefresh,
  usage,
}: {
  task: TaskRecord;
  units: Unit[];
  outputs: readonly ConversationOutput[];
  conversation: string;
  conversationQuestion?: PendingQuestion | null;
  onOpenFile?(path: string): void;
  onLocateEntry?(entry: number): void;
  onRefresh(): void;
  usage?: ConversationUsage;
}) {
  const status = statusOfTask(task, units);
  const awaitingConfirmation = isPlanAwaitingConfirmation(task, units, status);
  const effectiveCardStatus: TaskStatus = awaitingConfirmation ? "needs_you" : status;
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [govBusy, setGovBusy] = useState<string>();
  const [govError, setGovError] = useState<unknown>();
  const [auditMemo, setAuditMemo] = useState<{ markdown: string; lines: number; bytes: number; truncated: boolean } | null>(null);
  const [handoffBrief, setHandoffBrief] = useState<Record<string, unknown> | null>(null);

  const pendingMandatory = (() => {
    const t = task as unknown as {
      mandatoryReview?: { required?: boolean; state?: string; reviewer?: string; revision?: number; requestId?: string; reason?: string };
      steps: (typeof task.steps[number] & { mandatoryReview?: { required?: boolean; state?: string; reviewer?: string; revision?: number; requestId?: string; reason?: string } })[];
    };
    if (t.mandatoryReview?.required && t.mandatoryReview.state === "pending") {
      return { step: undefined as string | undefined, gate: t.mandatoryReview, revision: t.mandatoryReview.revision ?? task.revision };
    }
    const stepGate = t.steps.find((s) => s.status !== "dropped" && s.mandatoryReview?.required && s.mandatoryReview.state === "pending");
    if (stepGate?.mandatoryReview) {
      return { step: stepGate.id, gate: stepGate.mandatoryReview, revision: stepGate.mandatoryReview.revision ?? stepGate.revision };
    }
    return null;
  })();

  const decideMandatory = async (decision: "approved" | "rejected" | "unavailable_blocked") => {
    if (!pendingMandatory || govBusy) return;
    setGovBusy(decision);
    setGovError(undefined);
    try {
      await request("POST", `/api/conversations/${conversation}/plans/${task.id}/mandatory-review`, {
        action: "decide",
        reviewer: pendingMandatory.gate.reviewer ?? "independent-reviewer",
        decision,
        revision: pendingMandatory.revision,
        ...(pendingMandatory.gate.requestId ? { request_id: pendingMandatory.gate.requestId } : {}),
        ...(pendingMandatory.step ? { step: pendingMandatory.step } : {}),
        recorded_by: "user",
        actor_mode: "operator_proxy",
        reason: `Recorded ${decision} via TaskCard`,
      });
      window.dispatchEvent(new Event(CHANGED));
      onRefresh();
    } catch (failure) {
      setGovError(failure);
    } finally {
      setGovBusy(undefined);
    }
  };

  const loadAuditMemo = async () => {
    if (auditMemo) { setAuditMemo(null); return; }
    setGovBusy("audit");
    setGovError(undefined);
    try {
      const res = await request<{ markdown: string; lines: number; bytes: number; truncated: boolean }>(
        "GET",
        `/api/conversations/${conversation}/plans/${task.id}/audit-export`,
      );
      setAuditMemo(res);
    } catch (failure) {
      setGovError(failure);
    } finally {
      setGovBusy(undefined);
    }
  };

  const loadHandoffBrief = async () => {
    if (handoffBrief) { setHandoffBrief(null); return; }
    setGovBusy("handoff");
    setGovError(undefined);
    try {
      const res = await request<Record<string, unknown>>(
        "GET",
        `/api/conversations/${conversation}/plans/${task.id}/handoff-brief`,
      );
      setHandoffBrief(res);
    } catch (failure) {
      setGovError(failure);
    } finally {
      setGovBusy(undefined);
    }
  };
  const keptSteps = useMemo(() => orderedSteps(task.steps), [task.steps]);
  const skipped = useMemo(() => skippedSteps(task.steps), [task.steps]);
  const [doersOpen, setDoersOpen] = useViewState(`task-card:${conversation}:${task.id}:doers`, () => false);
  // Files drawer is OPEN by default and remembered per card (§231.8).
  const [filesOpen, setFilesOpen] = useViewState(`task-card:${conversation}:${task.id}:files`, () => true);
  const [moreFilesOpen, setMoreFilesOpen] = useViewState(`task-card:${conversation}:${task.id}:more-files`, () => false);
  const [conclusionOpen, setConclusionOpen] = useState(false);
  const [skippedOpen, setSkippedOpen] = useState(false);

  // Live worked-for clock ticks ONLY inside the isolated <LiveClock> leaf while a unit is running (DTS-R-UX-10).
  const anyRunning = task.state === "active" && units.some((u) => u.status === "running");
  const workedTimer = (className?: string, title?: string) => (
    <LiveClock live={anyRunning}>
      {(now) => {
        const w = estimateWorkedMs(task, units, now);
        return w.ms > 0 ? <span className={className} title={title}>{formatDuration(w.ms)}</span> : null;
      }}
    </LiveClock>
  );
  const tokens = useMemo(() => taskTokenTotals(units, usage), [units, usage]);
  const artifacts = useMemo(() => taskArtifacts(task, units, outputs, conversation), [task, units, outputs, conversation]);
  const deliverables = artifacts.filter((a) => a.role === "deliverable");
  const processFiles = artifacts.filter((a) => a.role === "process");

  const deliveredCount = keptSteps.filter((s) => s.status === "delivered").length;
  const partialCount = keptSteps.filter((s) => s.status === "partial").length;
  const workingCount = keptSteps.filter((s) => nodeToneOf(s, units.filter((u) => u.step === s.id), status) === "working").length;
  const blockedCount = keptSteps.filter((s) => s.status === "blocked" || s.status === "stale").length;

  const progressWords = [
    copy.shared.deliveredOf(deliveredCount, keptSteps.length),
    partialCount ? copy.card.partial(partialCount) : "",
    workingCount ? copy.card.working(workingCount) : "",
    blockedCount && status !== "cancelled" ? copy.card.blocked(blockedCount) : "",
  ].filter(Boolean).join(" · ");

  // Active step for live line & default Reply target.
  const waitingUnit = units.find((u) => u.question && (u.status === "waiting_input" || u.status === "paused"));
  const openConvQuestion = matchingTaskQuestion(conversationQuestion, task.id);
  const activeStep =
    (waitingUnit?.step ? keptSteps.find((s) => s.id === waitingUnit.step) : undefined)
    ?? keptSteps.find((s) => s.status === "running")
    ?? keptSteps.find((s) => s.status === "blocked" || s.status === "stale")
    ?? keptSteps.find((s) => !finished(s.status) && waitsFor(s, keptSteps).length === 0)
    ?? keptSteps.at(-1);

  const liveLine = (() => {
    if (status === "awaiting_acceptance") return copy.card.reviewing;
    if (!activeStep) return copy.card.coordinating;
    const stepUnit = units.filter((u) => u.step === activeStep.id).at(-1);
    const meas = measurableStepProgress(stepUnit);
    const who = stepUnit ? workerName(stepUnit) : "";
    return [localizePlanStepTitle(activeStep), meas?.label, who].filter(Boolean).join(" · ");
  })();

  // Open issues for blocked reason.
  const openIssues = Object.values(task.issues ?? {}).filter((issue) => issue.resolution?.state !== "resolved");
  const blockedReason = openIssues[0]?.summary ?? units.find((u) => ["blocked", "failed", "timed_out"].includes(u.status))?.summary;

  const openTaskPage = () => navigatePath(taskUrl({ kind: "task", conversation, task: task.id }));
  const onReply = (event: MouseEvent) => {
    event.stopPropagation();
    const targetStep = activeStep ?? keptSteps[0];
    if (!targetStep) return;
    emitTaskReply({
      conversation,
      reference: { task: task.id, step: targetStep.id, path: [] },
      taskTitle: task.goal,
      stepTitle: localizePlanStepTitle(targetStep),
    });
  };

  const openArtifact = (item: TaskArtifactItem, event: MouseEvent) => {
    event.stopPropagation();
    if (item.filePath && onOpenFile) {
      event.preventDefault();
      onOpenFile(item.filePath);
    } else if (item.entryId !== undefined && onLocateEntry) {
      event.preventDefault();
      onLocateEntry(item.entryId);
    } else if (item.href) {
      event.preventDefault();
      navigatePath(item.href);
    }
  };

  const skippedToggle = skipped.length > 0 ? (
    <button
      type="button"
      className="link-button faint"
      style={{ fontSize: "0.75rem", textDecoration: "underline", textUnderlineOffset: 2 }}
      aria-expanded={skippedOpen}
      onClick={(e) => {
        e.stopPropagation();
        setSkippedOpen((v) => !v);
      }}
    >
      {copy.card.skipped(skipped.length)} {skippedOpen ? "▴" : "▾"}
    </button>
  ) : null;

  const skippedDrawer = skippedOpen && skipped.length > 0 ? (
    <ul
      className="stack"
      aria-label={copy.card.skippedSteps}
      style={{ gap: 4, margin: "6px 0 0", padding: "6px 10px", listStyle: "none", borderRadius: 6, border: "1px dashed var(--line)" }}
    >
      {skipped.map((step) => {
        const earlier = artifacts.find((a) => a.stepId === step.id && (a.filePath || a.href));
        return (
          <li key={step.id} className="row between faint" style={{ gap: 8, fontSize: "0.75rem" }}>
            <span style={{ textDecoration: "line-through", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>
              {localizePlanStepTitle(step)}
            </span>
            {earlier ? (
              <a
                className="link-button faint"
                style={{ fontSize: "0.71875rem", flex: "none" }}
                href={earlier.href ?? "#"}
                onClick={(e) => openArtifact(earlier, e)}
              >
                {copy.artifact.earlierVersion}
              </a>
            ) : null}
          </li>
        );
      })}
    </ul>
  ) : null;

  const sendPlanAction = async (actionText: string, cancel = false) => {
    if (confirmBusy) return;
    setConfirmBusy(true);
    try {
      if (cancel) {
        await request("POST", `/api/conversations/${conversation}/plans/${task.id}`, { action: "cancel" });
      } else {
        await request("POST", `/api/conversations/${conversation}/messages`, {
          text: actionText,
          requestId: crypto.randomUUID(),
        });
      }
      window.dispatchEvent(new Event(CHANGED));
      onRefresh();
    } finally {
      setConfirmBusy(false);
    }
  };

  return (
    <article className={`task-card ${effectiveCardStatus}`} data-task-card={task.id} data-plan={task.id}>
      <div className="task-card-head">
        <button type="button" className="task-card-title-wrap task-card-open-btn" onClick={openTaskPage}>
          <div className="task-card-title-row">
            <span className="task-card-title">{task.goal}</span>
            <TaskStatusBadge status={effectiveCardStatus} awaitingConfirmation={awaitingConfirmation} />
          </div>
        </button>
        <div className="task-card-head-actions">
          <button type="button" className="button quiet small task-card-reply-btn" onClick={onReply} title={copy.card.replyTitle}>
            <Icon name="chat" size={13} /> {copy.shared.reply}
          </button>
          <a className="icon-button small" {...taskLink({ kind: "task", conversation, task: task.id })} title={copy.card.openDetails} aria-label={copy.card.openTask(task.goal)}>
            <Icon name="open" size={14} />
          </a>
        </div>
      </div>

      <div className="task-card-body">
        {/* Working / Awaiting acceptance */}
        {(status === "working" || status === "awaiting_acceptance" || status === "paused") ? (
          <>
            <div className="task-card-live-row">
              <span className="task-card-live-text">
                <span className="task-card-live-label" title={status === "paused" ? copy.card.pausedResume : liveLine}>
                  {status === "paused" ? copy.card.pausedResume : liveLine}
                </span>
                {status === "working" && anyRunning ? <span className="task-live-dots" aria-hidden="true"><i /><i /><i /></span> : null}
              </span>
              {workedTimer("task-card-timer", copy.card.activeTime)}
            </div>
            <TaskSegments steps={keptSteps} units={units} taskStatus={status} reviewBlocker={task.review_blocker} />
            <div className="task-card-progress-meta">
              <span className="row wrap" style={{ gap: 8 }}>
                <span>{progressWords}</span>
                {skippedToggle}
              </span>
              {tokens ? <span>{formatTokens(tokens.tokens)}</span> : null}
            </div>
            {skippedDrawer}
            {taskHasReviewHold(task) ? <ReviewBlockerNotice compact task={task} steps={keptSteps} /> : null}
          </>
        ) : null}

        {/* Needs you (includes plans awaiting user confirmation, never mislabeled Blocked — RAQS-U07) */}
        {effectiveCardStatus === "needs_you" ? (
          <>
            <TaskSegments steps={keptSteps} units={units} taskStatus={effectiveCardStatus} reviewBlocker={task.review_blocker} />
            <div className="task-card-progress-meta">
              <span className="row wrap" style={{ gap: 8 }}>
                <span>{progressWords}</span>
                {skippedToggle}
              </span>
              {workedTimer()}
            </div>
            {skippedDrawer}
            {taskHasReviewHold(task) ? <ReviewBlockerNotice compact task={task} steps={keptSteps} /> : null}
            {waitingUnit ? (
              <InlineTaskQuestion unit={waitingUnit} conversation={conversation} onDone={onRefresh} />
            ) : openConvQuestion ? (
              <>
                {awaitingConfirmation ? (
                  <div className="task-card-question stack" style={{ gap: 6, marginBottom: 6 }} data-plan-protocol={task.id}>
                    <span className="task-review-field-label">{copy.reviewBlocker.protocol.heading}</span>
                    <dl className="facts compact" style={{ margin: 0 }}>
                      {extractPlanProtocolChecklist(task, openConvQuestion.text).map((field) => (
                        <div key={field.key} className="row between" style={{ gap: 8 }}>
                          <dt>{field.label}</dt>
                          <dd className={field.undecided ? "faint" : undefined} data-protocol-undecided={field.undecided ? "true" : "false"}>{field.value}</dd>
                        </div>
                      ))}
                    </dl>
                  </div>
                ) : null}
                <InlineCoordinatorQuestion question={openConvQuestion} conversation={conversation} onDone={onRefresh} />
              </>
            ) : awaitingConfirmation ? (
              <div className="task-card-question stack" style={{ gap: 8 }} onClick={(e) => e.stopPropagation()} data-awaiting-confirmation={task.id}>
                <div style={{ fontSize: "0.8125rem" }}>{copy.reviewBlocker.awaitingConfirmNote}</div>
                <div className="stack" style={{ gap: 4 }} data-plan-protocol={task.id}>
                  <span className="task-review-field-label">{copy.reviewBlocker.protocol.heading}</span>
                  <dl className="facts compact" style={{ margin: 0 }}>
                    {extractPlanProtocolChecklist(task).map((field) => (
                      <div key={field.key} className="row between" style={{ gap: 8 }}>
                        <dt>{field.label}</dt>
                        <dd className={field.undecided ? "faint" : undefined} data-protocol-undecided={field.undecided ? "true" : "false"}>{field.value}</dd>
                      </div>
                    ))}
                  </dl>
                </div>
                <div className="row wrap" style={{ gap: 8 }}>
                  <button type="button" className="button small" disabled={confirmBusy} onClick={() => void sendPlanAction(copy.reviewBlocker.confirmStart)}>
                    {copy.reviewBlocker.confirmStart}
                  </button>
                  <button type="button" className="button secondary small" disabled={confirmBusy} onClick={onReply}>
                    {copy.reviewBlocker.modifyPlan}
                  </button>
                  <button type="button" className="button quiet small" disabled={confirmBusy} onClick={() => void sendPlanAction(copy.reviewBlocker.cancelPlan, true)}>
                    {copy.reviewBlocker.cancelPlan}
                  </button>
                </div>
              </div>
            ) : (
              <div className="task-card-question" onClick={(e) => e.stopPropagation()}>
                <div className="row between" style={{ gap: 8 }}>
                  <span style={{ fontSize: "0.8125rem", fontWeight: 550 }}>
                    <Icon name="ask" size={14} /> {copy.card.waitingApproval}
                  </span>
                  <button type="button" className="button small" onClick={onReply}>{copy.shared.reply}</button>
                </div>
              </div>
            )}
          </>
        ) : null}

        {/* Planned / Blocked / Stopped */}
        {(effectiveCardStatus === "planned" || effectiveCardStatus === "blocked" || effectiveCardStatus === "cancelled") ? (
          <>
            <TaskSegments steps={keptSteps} units={units} taskStatus={status} reviewBlocker={task.review_blocker} />
            <div className="task-card-progress-meta">
              <span className="row wrap" style={{ gap: 8 }}>
                <span>{progressWords}</span>
                {skippedToggle}
              </span>
              {workedTimer()}
            </div>
            {skippedDrawer}
            {status === "blocked" && taskHasReviewHold(task) ? (
              <ReviewBlockerNotice compact task={task} steps={keptSteps} />
            ) : null}
            {blockedReason ? (
              <div className="task-card-reason">{blockedReason}</div>
            ) : (status === "planned" || status === "blocked") && !taskHasReviewHold(task) && units.length === 0 && deliveredCount === 0 ? (
              <div className="faint" style={{ fontSize: "0.78125rem" }}>{copy.card.notStarted}</div>
            ) : status === "cancelled" ? (
              <div className="faint" style={{ fontSize: "0.78125rem" }}>{copy.card.stoppedByRequest}</div>
            ) : null}
          </>
        ) : null}

        {/* Completed / Completed with limits */}
        {(status === "completed" || status === "completed_with_limits") ? (
          <>
            {task.acceptance?.conclusion ? (() => {
              const long = task.acceptance.conclusion.length > 220;
              return (
                <div className="task-card-conclusion-wrap">
                  <div className={`task-card-conclusion${long && !conclusionOpen ? " clamped" : ""}`}>
                    <Markdown text={task.acceptance.conclusion} />
                  </div>
                  {long ? (
                    <button
                      type="button"
                      className="link-button"
                      style={{ fontSize: "0.75rem", marginTop: 2 }}
                      onClick={() => setConclusionOpen((v) => !v)}
                    >
                      {conclusionOpen ? copy.card.showLess : copy.card.showMore}
                    </button>
                  ) : null}
                </div>
              );
            })() : null}
            {status === "completed_with_limits" && task.acceptance?.limitations?.length ? (
              <details className="task-card-limits">
                <summary className="task-limits-summary">
                  <Icon name="alert" size={12} />
                  <span>{copy.card.limits(task.acceptance.limitations.length)}</span>
                  <Icon name="chevron" size={11} />
                </summary>
                <ul className="task-limits-list">
                  {task.acceptance.limitations.map((lim, i) => <li key={i}>{lim}</li>)}
                </ul>
              </details>
            ) : null}
            <TaskSegments steps={keptSteps} units={units} taskStatus={status} />
            <div className="task-card-progress-meta">
              <span className="row wrap" style={{ gap: 8 }}>
                <span>{progressWords}</span>
                {skippedToggle}
              </span>
              <span className="row" style={{ gap: 10 }}>
                {workedTimer()}
                {tokens ? <span>{formatTokens(tokens.tokens)}</span> : null}
              </span>
            </div>
            {skippedDrawer}
          </>
        ) : null}
      </div>

      {/* Deliverables (default OPEN, remembered per card) + Collapsed Working Files bundle (§231.8) */}
      {artifacts.length > 0 ? (
        <div className="task-files-section">
          <button
            type="button"
            className="task-files-toggle"
            aria-expanded={filesOpen}
            onClick={() => setFilesOpen(!filesOpen)}
          >
            <span className="row" style={{ gap: 6 }}>
              <Icon name="file" size={13} />
              <span>
                {deliverables.length > 0
                  ? copy.shared.deliverables(deliverables.length)
                  : copy.shared.intermediate(processFiles.length)}
              </span>
            </span>
            <Icon name="chevron" size={12} />
          </button>
          {filesOpen ? (
            <>
              {deliverables.length ? (
                <div className="task-deliverables-grid">
                  {deliverables.map((item) => {
                    const pres = artifactPresentation(item);
                    return (
                      <a
                        key={item.key}
                        className="task-deliverable-card"
                        href={item.href ?? "#"}
                        onClick={(e) => openArtifact(item, e)}
                        aria-label={`${item.title} — ${wave3.task.openOriginal}`}
                        title={[item.title, item.stepNumber ? copy.shared.step(item.stepNumber) : "", item.revision > 1 ? item.versionLabel : "", item.preview, wave3.task.openOriginal].filter(Boolean).join(" — ")}
                      >
                        <span className={`task-doc-sheet ${pres.badgeCls}`} aria-hidden="true">
                          <span className="task-doc-sheet-kind">{pres.badgeText}</span>
                          <span className="task-doc-sheet-bars"><i /><i /><i /></span>
                        </span>
                        <span className="task-deliverable-copy">
                          <span className="task-deliverable-title">{item.title}</span>
                          {item.preview ? <span className="task-deliverable-preview">{item.preview}</span> : null}
                          <span className="task-deliverable-meta">
                            <span>{pres.kindLabel}</span>
                            {item.stepNumber ? <span>· {copy.shared.step(item.stepNumber)}</span> : null}
                            {item.simulated ? <span className="badge warn" style={{ fontSize: "0.625rem" }}>{copy.shared.simulated}</span> : null}
                            <span>· {wave3.task.openOriginal}</span>
                          </span>
                        </span>
                      </a>
                    );
                  })}
                </div>
              ) : (
                <ul className="task-files-list">
                  {processFiles.map((item) => {
                    const pres = artifactPresentation(item);
                    return (
                      <li key={item.key} className="task-file-row">
                        <a className="task-file-link" href={item.href ?? "#"} onClick={(e) => openArtifact(item, e)} title={item.preview || item.title}>
                          <Icon name={item.kind === "study" ? "chart" : "file"} size={13} />
                          <span className="task-file-title">{item.title}</span>
                        </a>
                        <span className="task-file-meta">
                          <span className="task-role-tag process">{pres.kindLabel}</span>
                          {item.stepNumber ? <span>{copy.shared.step(item.stepNumber)}</span> : null}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              )}
              {deliverables.length > 0 && processFiles.length > 0 ? (
                <div className="task-working-pack" style={{ marginTop: 8, padding: "5px 8px" }}>
                  <div className="task-working-pack-head">
                    <span className="task-working-pack-title" style={{ fontSize: "0.71875rem" }}>
                      <Icon name="folder" size={12} />
                      <span>{copy.shared.intermediate(processFiles.length)}</span>
                    </span>
                    <button type="button" className="link-button" style={{ fontSize: "0.71875rem" }} aria-expanded={moreFilesOpen} onClick={() => setMoreFilesOpen(!moreFilesOpen)}>
                      {moreFilesOpen ? copy.shared.hide : copy.shared.inspect}
                    </button>
                  </div>
                  {moreFilesOpen ? (
                    <ul className="task-files-list" style={{ marginTop: 2 }}>
                      {processFiles.map((item) => {
                        const pres = artifactPresentation(item);
                        return (
                          <li key={item.key} className="task-file-row">
                            <a className="task-file-link" href={item.href ?? "#"} onClick={(e) => openArtifact(item, e)}>
                              <Icon name={item.kind === "study" ? "chart" : "file"} size={13} />
                              <span className="task-file-title">{item.title}</span>
                            </a>
                            <span className="task-file-meta">
                              <span className="task-role-tag process">{pres.kindLabel}</span>
                              {item.stepNumber ? <span>{copy.shared.step(item.stepNumber)}</span> : null}
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                  ) : null}
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      ) : null}

      {/* Mandatory Review Gate adjudication & IC Audit / Handoff Brief controls (GAP-R-04 / GAP-Q-01 / GAP-R-09) */}
      {pendingMandatory ? (
        <div className="note warn stack" role="region" data-mandatory-review-gate="true" style={{ gap: 6, margin: "8px 0" }}>
          <div className="row between wrap" style={{ gap: 6 }}>
            <strong>
              {wave3.task.mandatoryGateTitle(
                pendingMandatory.gate.reviewer ?? wave3.task.defaultReviewer,
                pendingMandatory.step ? ` · ${pendingMandatory.step}` : "",
                pendingMandatory.revision,
              )}
            </strong>
          </div>
          {pendingMandatory.gate.reason ? <div className="faint">{pendingMandatory.gate.reason}</div> : null}
          <div className="row wrap" style={{ gap: 6 }}>
            <button type="button" className="button small" disabled={Boolean(govBusy)} onClick={() => void decideMandatory("approved")}>
              {govBusy === "approved" ? <Spinner /> : null} {wave3.task.approve}
            </button>
            <button type="button" className="button secondary small" disabled={Boolean(govBusy)} onClick={() => void decideMandatory("rejected")}>
              {govBusy === "rejected" ? <Spinner /> : null} {wave3.task.rejectRework}
            </button>
            <button type="button" className="button quiet small" disabled={Boolean(govBusy)} onClick={() => void decideMandatory("unavailable_blocked")}>
              {wave3.task.markUnavailable}
            </button>
          </div>
        </div>
      ) : null}
      {govError ? <ErrorNote error={govError} /> : null}
      {auditMemo ? (
        <div className="stack" style={{ gap: 4, margin: "8px 0" }} data-audit-projection-view="true">
          <div className="row between faint" style={{ fontSize: "0.75rem" }}>
            <span>{wave3.task.auditMemoTitle(auditMemo.lines, auditMemo.bytes)}</span>
            <button type="button" className="link-button" onClick={() => setAuditMemo(null)}>{wave3.task.close}</button>
          </div>
          <div style={{ maxHeight: 280, overflow: "auto", padding: 8, border: "1px solid var(--line)", borderRadius: 6 }}>
            <Markdown text={auditMemo.markdown} />
          </div>
        </div>
      ) : null}
      <QuantICGovernancePanel task={task} />
      {handoffBrief ? (() => {
        const spilled = Boolean(handoffBrief.spilled);
        const brief = (handoffBrief.brief as Record<string, unknown> | undefined) ?? undefined;
        const payload = (handoffBrief.payload as Record<string, unknown> | undefined) ?? undefined;
        const steps = Array.isArray(brief?.steps) ? (brief.steps as { id?: string; title?: string; status?: string; summary?: string }[]) : [];
        return (
          <div className="stack" style={{ gap: 6, margin: "8px 0", padding: "8px 10px", border: "1px solid var(--line)", borderRadius: 6 }} data-handoff-brief-view="true">
            <div className="row between faint" style={{ fontSize: "0.75rem" }}>
              <strong>{wave3.task.handoffBriefTitle}</strong>
              <button type="button" className="link-button" onClick={() => setHandoffBrief(null)}>{wave3.task.close}</button>
            </div>
            {spilled ? (
              <div className="row wrap" style={{ gap: 6, alignItems: "center", fontSize: "0.75rem" }}>
                <span className="badge warn">{wave3.task.spilledToArtifact}</span>
                {typeof payload?.handle === "string" ? <code>{payload.handle}</code> : null}
              </div>
            ) : (
              <div className="stack" style={{ gap: 4, fontSize: "0.78125rem" }}>
                {typeof brief?.goal === "string" ? <div>{brief.goal}</div> : null}
                {steps.length > 0 ? (
                  <ul className="steps" style={{ margin: 0 }}>
                    {steps.map((s, idx) => (
                      <li key={s.id ?? idx}>
                        <span>{s.title ? localizePlanStepTitle({ id: s.id, title: s.title }) : s.id}</span>
                        {s.status ? <span className="badge" style={{ marginLeft: 6 }}>{s.status}</span> : null}
                        {s.summary ? <div className="faint">{s.summary}</div> : null}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            )}
            <details className="more">
              <summary className="faint" style={{ fontSize: "0.75rem" }}>{wave3.task.rawJsonDetails}</summary>
              <pre className="audit-text" style={{ maxHeight: 220, overflow: "auto", margin: "6px 0 0" }}>{JSON.stringify(handoffBrief, null, 2)}</pre>
            </details>
          </div>
        );
      })() : null}

      {/* Doers footer (opens in place to show per-doer time & tokens) */}
      <div className="task-card-footer">
        <button type="button" className="task-doers-trigger" aria-expanded={doersOpen} onClick={() => setDoersOpen(!doersOpen)}>
          {units.length ? <Faces units={units} owner={conversation} /> : <Icon name="person" size={14} />}
          <span>{units.length ? [...new Set(units.map(workerName))].slice(0, 3).join(copy.shared.list) : copy.doer.assistant}</span>
          <Icon name="chevron" size={11} />
        </button>
        <div className="row wrap" style={{ gap: 8 }}>
          <button type="button" className="link-button" style={{ fontSize: "0.75rem" }} disabled={govBusy === "audit"} onClick={() => void loadAuditMemo()}>
            {wave3.task.auditMemoButton}
          </button>
          <button type="button" className="link-button" style={{ fontSize: "0.75rem" }} disabled={govBusy === "handoff"} onClick={() => void loadHandoffBrief()}>
            {wave3.task.handoffBriefButton}
          </button>
          <a className="link-button" style={{ fontSize: "0.75rem" }} {...taskLink({ kind: "task", conversation, task: task.id })}>
            {copy.card.openTaskLink} <Icon name="chevron" size={11} />
          </a>
        </div>
      </div>

      {doersOpen ? (
        <div className="task-doers-panel">
          {units.length ? units.map((unit) => {
            const uTok = unitTokenTotals(unit, usage);
            const step = task.steps.find((s) => s.id === unit.step);
            return (
              <div key={unit.name} className="task-doer-row">
                <span className="task-doer-who">
                  <WorkFace unit={unit} owner={conversation} size={18} />
                  <span>{workerName(unit)}</span>
                  {step ? <span className="faint">· {localizePlanStepTitle(step)}</span> : null}
                </span>
                <span className="faint" style={{ fontVariantNumeric: "tabular-nums" }}>
                  {uTok ? formatTokens(uTok.tokens) : humanUnitStatus(unit.status)}
                </span>
              </div>
            );
          }) : (
            <div className="faint" style={{ fontSize: "0.75rem" }}>{copy.card.coordinatedDirectly}</div>
          )}
        </div>
      ) : null}
    </article>
  );
}

/** One-line anchor left in earlier turns when a Task has moved down to a newer turn (§231.8). */
export function TaskAnchor({
  task,
  revision,
  reason,
  onJump,
}: {
  task: TaskRecord;
  revision?: number;
  reason?: string;
  onJump(taskId: string): void;
}) {
  return (
    <div className="task-anchor-line">
      <Icon name="plan" size={13} />
      <strong>{task.goal}</strong>
      {(revision ?? task.revision) > 1 ? <span>· {copy.card.planRevision(revision ?? task.revision)}</span> : null}
      {reason ? <span className="faint">· {reason}</span> : null}
      <button type="button" className="task-anchor-jump" onClick={() => onJump(task.id)}>
        {copy.card.latestBelow}
      </button>
    </div>
  );
}

/** Single-row top strip inside Conversation showing active Tasks under way (§231.8). */
export function TaskStrip({
  conversation,
  tasks,
  units,
}: {
  conversation: string;
  tasks: readonly TaskRecord[];
  units: readonly Unit[];
}) {
  const active = tasks
    .map((task) => ({ task, own: units.filter((u) => u.plan === task.id), status: statusOfTask(task, units.filter((u) => u.plan === task.id)) }))
    .filter((entry) => !["completed", "completed_with_limits", "cancelled"].includes(entry.status));

  if (!active.length) return null;
  const scrollToCard = (taskId: string) => {
    const card = document.querySelector<HTMLElement>(`[data-conversation="${CSS.escape(conversation)}"] [data-task-card="${CSS.escape(taskId)}"]`)
      ?? document.querySelector<HTMLElement>(`[data-task-card="${CSS.escape(taskId)}"]`);
    if (card) {
      card.scrollIntoView({ block: "center", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
      card.classList.add("located");
      window.setTimeout(() => card.classList.remove("located"), 1400);
    } else {
      navigatePath(taskUrl({ kind: "task", conversation, task: taskId }));
    }
  };
  return (
    <div className="task-strip" role="region" aria-label={copy.card.underWay}>
      <span className="task-strip-label">{copy.card.underWay}</span>
      {active.map(({ task, status }) => {
        const kept = task.steps.filter((s) => s.status !== "dropped");
        const done = kept.filter((s) => s.status === "delivered").length;
        return (
          <span key={task.id} className={`task-strip-pill ${status}`}>
            <button type="button" className="task-strip-scroll-btn" onClick={() => scrollToCard(task.id)} title={copy.card.locate}>
              {status === "working" ? <RunningRing size={12} /> : <Icon name={status === "needs_you" ? "alert" : status === "paused" ? "pause" : "plan"} size={12} />}
              <span className="task-strip-title">{task.goal}</span>
              <span className="task-strip-count faint">{done}/{kept.length}</span>
            </button>
            <a className="task-strip-open-link" {...taskLink({ kind: "task", conversation, task: task.id })} title={copy.card.openFull} aria-label={copy.card.openPage(task.goal)}>
              <Icon name="open" size={11} />
            </a>
          </span>
        );
      })}
    </div>
  );
}

/** Utility: load a conversation's usage map once (shared by TaskCard & TaskPage). */
export function useConversationUsage(conversation: string | undefined, deps: readonly unknown[]) {
  return useLoad<ConversationUsage | undefined>(
    conversation ? get<ConversationUsage>(`/api/conversations/${conversation}/usage`, 10_000) : async () => undefined,
    [conversation, ...deps],
  );
}
