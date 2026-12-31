// Three-way synchronized Task Page (/c/:id/tasks/:task?step=...) (§231.4 & §231.8):
// Top single-row Stepper ↔ Left interactive 190px-node DAG + collapsible Artifacts strip
// ↔ Right per-step Checkpoints timeline & Task › step Reply Composer.

import { Dialog } from "@base-ui/react/dialog";
import { type KeyboardEvent, type MouseEvent, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { urlOf } from "../../../src/shared/pages.ts";
import { finished, ordered, waitsFor } from "../../../src/shared/work-view.ts";
import { ApiError, CHANGED, type ConversationSummary, fetchQuery, follow, get, type PlanStep, request, type SubUnit, type Unit } from "../api.ts";
import { FileContent } from "../assets/FileContent.tsx";
import { navigatePath, pageLink, taskLink, taskUrl } from "../router.ts";
import { Icon } from "../ui/icons.tsx";
import { CopyText } from "../ui/CopyText.tsx";
import { ErrorNote, Spinner, useLoad, when } from "../ui/kit.tsx";
import { confirmDialog } from "../ui/ConfirmDialog.tsx";
import { LiveClock } from "../ui/ElapsedSince.tsx";
import { useNoteFile } from "../ui/noteFile.ts";
import type { ConversationOutput } from "../ui/outputs.tsx";
import { useViewState } from "../ui/viewState.ts";
import { kindBadgeOf } from "../viewer/kind.ts";
import { wave3 } from "../i18n/wave3.ts";
import { localizeAgentName, localizePlanStepDeliverable, localizePlanStepTitle } from "../ui/builtinAgents.ts";
import { type ComputedBarrierRail, type ComputedEdge, computeDagGeometry, connectedSubgraph, type DagBox, type DagEdgeSpec } from "./dagGeometry.ts";
import { triggerZipDownload, type ZipEntry } from "./zipBundle.ts";
import { Markdown } from "./Markdown.tsx";
import { DecisionCard, type PendingQuestion } from "./Question.tsx";
import { HIDDEN_TOOLS } from "./toolLabels.ts";
import { conversationWorking, emptyTimeline, items as extractItems, reduce } from "./model.ts";
import { Faces, useUnitControls, WorkFace, workerName } from "./Work.tsx";
import { InlineCoordinatorQuestion, matchingTaskQuestion, QuantICGovernancePanel, ReviewBlockerNotice, RunningRing, TaskStatusBadge, useConversationUsage } from "./TaskCard.tsx";
import {
  artifactPresentation,
  type ConversationUsage,
  estimateWorkedMs,
  type ExplicitReplyTarget,
  formatDuration,
  formatTokens,
  humanUnitStatus,
  measurableStepProgress,
  NODE_TONE_LABEL,
  type NodeTone,
  nodeToneOf,
  orderedSteps,
  pastActionText,
  presentActionText,
  replacedSteps,
  resolveTaskReply,
  reviewBlockerPresentation,
  skippedSteps,
  statusOfTask,
  type TaskArtifactItem,
  taskArtifacts,
  taskHasReviewHold,
  type TaskRecord,
  type TaskStep,
  taskTokenTotals,
  unitTokenTotals,
} from "./taskModel.ts";
import { settledQuestion, teamPurpose, teamStageLabel, teamWorkflow } from "./collaboration.ts";
import { selectionMethod, selectionOutcome } from "../ui/processReading.ts";
import "./task.css";
import { common } from "../i18n/common.ts";
import { tasks as copy } from "../i18n/tasks.ts";

const DECISION_LABEL: Record<string, string> = copy.page.decisions;

type ReplyTarget = ExplicitReplyTarget;

type DrillView =
  | { kind: "subplan"; stepId: string; stepNumber: number; stepTitle: string; unitName: string; subStepId?: string }
  | { kind: "team"; stepId: string; stepNumber: number; stepTitle: string; unitName: string };

type WorkingFileEntry = {
  key: string;
  title: string;
  kind?: TaskArtifactItem["kind"];
  subtitle?: string;
  filePath?: string;
  href?: string;
  preview?: string;
  outputId?: string;
  roleLabel?: string;
  tagLabel?: string;
  badgeLabel?: string;
  badgeKind?: string;
};

/** Inline quick-preview modal for inspecting a Deliverable, Step handoff, or Working file without leaving the Task page. Base UI's
 *  dialog (§235) traps focus inside, returns it to the opener, closes on Escape or a press on the backdrop, and locks
 *  the page's scroll while open. */
function WorkingFilePreviewModal({ file, onClose }: { file: WorkingFileEntry; onClose(): void }) {
  const loaded = useNoteFile(file.filePath);
  const outputPublication = useMemo(() => {
    if (!file.href) return undefined;
    try {
      return new URL(file.href, window.location.origin).searchParams.get("publication") ?? undefined;
    } catch {
      return undefined;
    }
  }, [file.href]);
  const outputUrl = file.outputId
    ? `/api/outputs/${encodeURIComponent(file.outputId)}${outputPublication ? `?publication=${encodeURIComponent(outputPublication)}` : ""}`
    : undefined;
  const outputLoaded = useLoad(
    outputUrl ? get<{ title: string; text: string; body?: string | null; format?: string; evidence?: string[] }>(outputUrl) : async () => undefined,
    [outputUrl],
  );
  const outputWorkRefs = useMemo(() => new Set(outputLoaded.value?.evidence ?? []), [outputLoaded.value?.evidence]);
  const fullHref = file.href ?? (file.filePath ? urlOf({ page: "note", params: { path: file.filePath } }) : undefined);
  const activeText = file.outputId ? outputLoaded.value?.text : file.filePath ? loaded.value?.text : file.preview;
  const activePath = file.outputId ? (outputLoaded.value?.body ?? `${file.title}.md`) : (file.filePath ?? `${file.title}.md`);
  const inferredBadge = kindBadgeOf(activePath);
  const badge = file.badgeLabel ? { kind: file.badgeKind ?? "text", label: file.badgeLabel } : inferredBadge;
  const isCompactSummary = !file.filePath && !file.outputId;
  return (
    <Dialog.Root open onOpenChange={(open) => { if (!open) onClose(); }}>
      <Dialog.Portal>
      <Dialog.Backdrop className="task-preview-modal-backdrop" />
      <Dialog.Popup className={`task-preview-modal${isCompactSummary ? " compact" : ""}`} aria-label={copy.page.preview.label(file.title)}>
        <div className="task-preview-modal-head">
          <div className="row" style={{ gap: 10, minWidth: 0, flex: 1 }}>
            <span className={`viewer-kind-badge viewer-kind-${badge.kind}`}>{badge.label}</span>
            <div className="stack" style={{ gap: 2, minWidth: 0 }}>
              <Dialog.Title className="task-preview-modal-title">{file.title}</Dialog.Title>
              <span className="faint" style={{ fontSize: "0.75rem" }}>
                {file.roleLabel ?? copy.page.preview.workingFile}
                {file.subtitle ? ` · ${file.subtitle}` : file.roleLabel ? "" : ` · ${copy.page.preview.notSubmitted}`}
              </span>
            </div>
          </div>
          <div className="row" style={{ gap: 6, flex: "none" }}>
            {activeText ? <CopyText text={activeText} label={copy.page.preview.copy} /> : null}
            {fullHref ? (
              <a
                className="button secondary small"
                href={fullHref}
                onClick={(e) => {
                  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                  e.preventDefault();
                  onClose();
                  navigatePath(fullHref);
                }}
              >
                <Icon name="open" size={13} /> {copy.page.preview.openFull}
              </a>
            ) : null}
            <Dialog.Close className="icon-button" aria-label={copy.page.preview.close} title={copy.page.preview.closeTitle}>
              <Icon name="close" size={15} />
            </Dialog.Close>
          </div>
        </div>
        <div className="task-preview-modal-body">
          {file.outputId ? (
            outputLoaded.loading && !outputLoaded.value ? (
              <div className="row faint" role="status"><Spinner /> {copy.page.preview.loadingDeliverable}</div>
            ) : outputLoaded.error ? (
              <ErrorNote error={outputLoaded.error} />
            ) : outputLoaded.value?.text ? (
              <FileContent path={activePath} text={outputLoaded.value.text} source={false} showSource outline hideBadge pageTitle={file.title} output={file.outputId} {...(outputPublication ? { publication: outputPublication } : {})} workRefs={outputWorkRefs} />
            ) : file.preview ? (
              <Markdown text={file.preview} />
            ) : (
              <div className="faint">{copy.page.preview.openForRecords}</div>
            )
          ) : file.filePath ? (
            loaded.loading && !loaded.value ? (
              <div className="row faint" role="status"><Spinner /> {copy.page.preview.loadingFile}</div>
            ) : loaded.error ? (
              <ErrorNote error={loaded.error} />
            ) : loaded.value?.text ? (
              <FileContent path={file.filePath} text={loaded.value.text} source={false} showSource outline hideBadge pageTitle={file.title} />
            ) : (
              <div className="faint">{copy.page.preview.emptyFile}</div>
            )
          ) : file.preview ? (
            <Markdown text={file.preview} />
          ) : (
            <div className="faint">{copy.page.preview.unavailable}</div>
          )}
        </div>
      </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** Live recorded actions for a step's unit (§231.4): newest running action in present tense + 1.05s dots,
 *  earlier actions in past tense, new rows fade-up (0.3s), verbatim interim notes preserved. */
function StepActions({ unit, live }: { unit: Unit; live: boolean }) {
  const [timeline, dispatch] = useReducer((state: typeof emptyTimeline, events: any[]) => events.reduce(reduce, state), emptyTimeline);
  const [loaded, setLoaded] = useState(false);
  const [offline, setOffline] = useState(false);
  const baselineCount = useRef<number | null>(null);

  useEffect(() => {
    setLoaded(false);
    setOffline(false);
    baselineCount.current = null;
    dispatch([{ type: "snapshot", entries: [] }]);
  }, [unit.conversation]);

  const active = live || ["running", "waiting_input", "paused"].includes(unit.status) || conversationWorking(timeline);

  useEffect(() => {
    setOffline(false);
    return follow(
      `/api/units/${unit.conversation}/events`,
      (events) => {
        setOffline(false);
        if (events.some((e) => e.type === "snapshot")) setLoaded(true);
        dispatch(events);
      },
      () => setOffline(true),
      active ? "poll" : "snapshot",
    );
  }, [unit.conversation, active]);

  const parsed = useMemo(() => extractItems(timeline), [timeline]);
  const rows = useMemo(() => {
    const list: ({ kind: "action"; id: string; name: string; args: unknown; running: boolean; isError?: boolean } | { kind: "note"; id: string; text: string })[] = [];
    for (const item of parsed.items) {
      if (item.kind !== "assistant") continue;
      item.blocks.forEach((block, idx) => {
        if (block.type === "text" && block.text.trim()) {
          list.push({ kind: "note", id: `${item.id}-t-${idx}`, text: block.text.trim() });
        } else if (block.type === "toolCall" && !HIDDEN_TOOLS.has(block.name)) {
          const result = parsed.results.get(block.id);
          const isRunning = !result && Boolean(timeline.running[block.id]);
          list.push({
            kind: "action",
            id: block.id,
            name: block.name,
            args: block.arguments,
            running: isRunning,
            ...(result?.isError ? { isError: true } : {}),
          });
        }
      });
    }
    return list;
  }, [parsed, timeline.running]);

  useEffect(() => {
    if (loaded && baselineCount.current === null) {
      baselineCount.current = rows.length;
    }
  }, [loaded, rows.length]);

  const streaming = (timeline.streaming ?? []).flatMap((b) => (b.type === "text" ? [b.text] : [])).join("").trim();

  if (!loaded && !offline) {
    return <div className="row faint" style={{ fontSize: "0.75rem", paddingTop: 6 }} role="status"><Spinner /> {copy.page.activity.loading}</div>;
  }
  if (offline && !rows.length) {
    return <div className="faint" style={{ fontSize: "0.75rem", paddingTop: 6 }}>{active ? copy.page.activity.reconnecting : copy.page.activity.unreadable}</div>;
  }
  if (!rows.length && !streaming) {
    return <div className="faint" style={{ fontSize: "0.75rem", paddingTop: 6 }}>{active ? copy.page.activity.starting : copy.page.activity.none}</div>;
  }

  const knownBaseline = baselineCount.current ?? rows.length;
  // Find the single newest running action so only it renders in present tense with live dots.
  const newestRunningIdx = rows.findLastIndex((r) => r.kind === "action" && r.running);

  return (
    <ul className="task-action-list" aria-label={copy.page.activity.label}>
      {rows.map((row, idx) => {
        const isNew = idx >= knownBaseline;
        if (row.kind === "note") {
          return (
            <li key={row.id} className={`task-interim-note${isNew ? " task-action-new" : ""}`}>
              <Markdown text={row.text} />
            </li>
          );
        }
        const isCurrentRunning = idx === newestRunningIdx;
        const label = isCurrentRunning ? presentActionText(row.name, row.args) : pastActionText(row.name, row.args);
        return (
          <li key={row.id} className={`task-action-row${isCurrentRunning ? " live" : ""}${isNew ? " task-action-new" : ""}`}>
            <span style={{ flex: "none", marginTop: 2 }}>
              {isCurrentRunning ? (
                <RunningRing size={12} />
              ) : row.isError ? (
                <Icon name="alert" size={12} />
              ) : (
                <Icon name="check" size={12} />
              )}
            </span>
            <span>
              {label}
              {isCurrentRunning ? <span className="task-live-dots" aria-hidden="true"><i /><i /><i /></span> : null}
            </span>
          </li>
        );
      })}
      {streaming ? (
        <li className="task-interim-note task-action-new">
          <Markdown text={streaming} />
        </li>
      ) : null}
    </ul>
  );
}

/** Inline Lane-1 Question answering inside a Checkpoint (§231.6), backed by unified DecisionCard. */
function CheckpointQuestion({ unit, conversation, stepLabel, onAnswered }: { unit: Unit; conversation: string; stepLabel?: string; onAnswered(): void }) {
  const controls = useUnitControls(unit, conversation);
  const [sendingOption, setSendingOption] = useState<string>();
  if (!unit.question) return null;
  const submit = async (value: string) => {
    setSendingOption(value);
    try {
      await controls.send(value);
      onAnswered();
    } finally {
      setSendingOption(undefined);
    }
  };
  const skip = async () => {
    setSendingOption("\u0000skip");
    try {
      await controls.skip();
      onAnswered();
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
      stepContext={stepLabel}
      pausedNotice={unit.status === "paused" ? copy.shared.pausedOnReply : undefined}
      submitLabel={unit.status === "paused" ? copy.shared.answerResume : copy.shared.answer}
      onSubmit={submit}
      onSkip={skip}
    />
  );
}

/** Team stages & member drill-down inside a Checkpoint (§231.8). */
function TeamDrilldown({ unit, step, onReplySub }: { unit: Unit; step: TaskStep; onReplySub(path: string[], label: string): void }) {
  const [openMember, setOpenMember] = useState<string>();
  const team = unit.team;
  if (!team) return null;
  const childrenByName = new Map((unit.children ?? []).map((c) => [c.name, c]));
  return (
    <div className="task-team-stages">
      <div className="row between" style={{ fontSize: "0.75rem" }}>
        <span style={{ fontWeight: 550 }}>
          {teamPurpose(team.kind).label} · {teamWorkflow(team.topology).label}
        </span>
        <span className="faint">{copy.page.stages(team.stages.length)}</span>
      </div>
      {team.stages.map((stage, idx) => (
        <div key={stage.name || idx} className="task-team-stage-box">
          <div className="row between" style={{ fontSize: "0.75rem" }}>
            <strong>{copy.page.stage(idx + 1)}{stage.name ? ` · ${teamStageLabel(stage.name)}` : ""}</strong>
            <span className="faint">{stage.settled ? common.states.done : copy.page.running}</span>
          </div>
          {stage.members.map((member) => {
            const sub = childrenByName.get(member.name);
            const selected = team.selection?.winner?.name === member.name;
            const isExpanded = openMember === member.name;
            return (
              <div key={member.name} className="stack" style={{ gap: 4 }}>
                <div className="task-team-member-row">
                  <button
                    type="button"
                    className="link-button"
                    style={{ fontSize: "0.75rem", textAlign: "left" }}
                    onClick={() => setOpenMember(isExpanded ? undefined : member.name)}
                  >
                    {member.title} {selected ? copy.page.selectedMark : ""}
                  </button>
                  <span className="row" style={{ gap: 6 }}>
                    <span className="faint">{humanUnitStatus(member.status)}</span>
                    {sub ? (
                      <button
                        type="button"
                        className="button quiet small"
                        style={{ padding: "1px 6px", fontSize: "0.6875rem" }}
                        onClick={() => onReplySub([unit.name, sub.name], `${localizePlanStepTitle(step)} › ${member.title}`)}
                      >
                        {copy.shared.reply}
                      </button>
                    ) : null}
                  </span>
                </div>
                {isExpanded ? (
                  <div className="task-interim-note" style={{ marginLeft: 6 }}>
                    <span className="faint">{copy.page.status(humanUnitStatus(member.status))}</span>
                    {member.studyId ? (
                      <div style={{ marginTop: 6 }}>
                        <a className="link-button" style={{ fontSize: "0.75rem" }} {...pageLink({ page: "study", params: { id: member.studyId } })}>
                          {copy.page.openMemberReport}
                        </a>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      ))}
      {team.selection ? (
        <div className="task-interim-note">
          <strong>{copy.page.selectionMethod(selectionMethod(team.selection.method))}</strong>{" "}
          {team.selection.winner ? team.selection.winner.title : selectionOutcome(team.selection.outcome) ?? copy.page.completed}
          {team.summary ? ` — ${team.summary}` : ""}
        </div>
      ) : team.summary ? (
        <div className="task-interim-note">
          <Markdown text={team.summary} />
        </div>
      ) : null}
    </div>
  );
}

/** Nested sub-plan / child units drill-down inside a Checkpoint (§231.8). */
function SubPlanDrilldown({ unit, step, onReplySub }: { unit: Unit; step: TaskStep; onReplySub(path: string[], label: string): void }) {
  const subSteps = unit.plans.flatMap((p) => p.steps).filter((s) => s.status !== "dropped");
  const children = (unit.children ?? []).filter((c) => !c.member);
  if (!subSteps.length && !children.length) return null;

  const renderChildren = (list: SubUnit[], prefix: string[]) => (
    <ul className="task-subplan-list">
      {list.map((child) => (
        <li key={child.name} className="stack" style={{ gap: 4 }}>
          <div className="task-subplan-row">
            <span className="row" style={{ gap: 6, minWidth: 0 }}>
              <Icon name={child.studyId ? "chart" : "branch"} size={12} />
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{child.title}</span>
            </span>
            <span className="row" style={{ gap: 6, flex: "none" }}>
              <span className="faint" style={{ fontSize: "0.71875rem" }}>{humanUnitStatus(child.status)}</span>
              {child.studyId && child.status === "done" ? (
                <a className="link-button" style={{ fontSize: "0.71875rem" }} {...pageLink({ page: "study", params: { id: child.studyId } })}>{copy.shared.report}</a>
              ) : null}
              <button
                type="button"
                className="button quiet small"
                style={{ padding: "1px 6px", fontSize: "0.6875rem" }}
                onClick={() => onReplySub([...prefix, child.name], `${localizePlanStepTitle(step)} › ${child.title}`)}
              >
                {copy.shared.reply}
              </button>
            </span>
          </div>
          {child.children?.length ? renderChildren(child.children.filter((c) => !c.member), [...prefix, child.name]) : null}
        </li>
      ))}
    </ul>
  );

  return (
    <div className="stack" style={{ gap: 6 }}>
      {subSteps.length ? (
        <>
          <div className="faint" style={{ fontSize: "0.71875rem", fontWeight: 600 }}>{copy.page.subSteps(subSteps.filter((s) => finished(s.status)).length, subSteps.length)}</div>
          <ul className="task-subplan-list">
            {subSteps.map((sub, i) => (
              <li key={sub.id} className="task-subplan-row">
                <span>{i + 1}. {localizePlanStepTitle(sub)}</span>
                <span className="faint" style={{ fontSize: "0.71875rem" }}>{humanUnitStatus(sub.status)}</span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {children.length ? renderChildren(children, [unit.name]) : null}
    </div>
  );
}

/** Step-level Pause / Resume / Cancel controls inside a Checkpoint (§231.8). */
function StepControls({
  task,
  step,
  stepUnit,
  conversation,
  onChanged,
}: {
  task: TaskRecord;
  step: TaskStep;
  stepUnit: Unit | undefined;
  conversation: string;
  onChanged(): void;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>();

  const canPauseUnit = stepUnit && (stepUnit.status === "running" || stepUnit.status === "waiting_input");
  const canResumeUnit = stepUnit && stepUnit.status === "paused" && !stepUnit.question;
  const canCancelStep = task.state !== "cancelled" && !finished(step.status);

  if (!canPauseUnit && !canResumeUnit && !canCancelStep) return null;

  const pauseOrResume = async (mode: "pause" | "resume") => {
    if (!stepUnit || busy) return;
    setBusy(true);
    setErr(undefined);
    try {
      if (mode === "pause") {
        await request("POST", `/api/conversations/${conversation}/work/${stepUnit.name}/stop`, { mode: "pause" });
      } else {
        await request("POST", `/api/conversations/${conversation}/work/${stepUnit.name}/resume`, {});
      }
      onChanged();
    } catch (failure) {
      setErr(failure);
    } finally {
      setBusy(false);
    }
  };

  const cancelStep = async () => {
    if (busy) return;
    const dependents = task.steps.filter((s) => s.status !== "dropped" && (s.dependsOn ?? []).includes(step.id));
    const localizedTitle = localizePlanStepTitle(step);
    const msg = dependents.length
      ? copy.page.cancelStepWithDependents(localizedTitle, dependents.map((d) => localizePlanStepTitle(d)).join(copy.shared.list))
      : copy.page.cancelStep(localizedTitle);
    if (!(await confirmDialog(msg))) return;
    setBusy(true);
    setErr(undefined);
    try {
      await request("POST", `/api/conversations/${conversation}/plans/${task.id}`, { action: "cancel", step: step.id });
      onChanged();
    } catch (failure) {
      setErr(failure);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="row" style={{ gap: 6 }}>
      {canPauseUnit ? (
        <button type="button" className="button quiet small" disabled={busy} onClick={() => void pauseOrResume("pause")} title={copy.page.pauseStep}>
          <Icon name="pause" size={12} /> {copy.shared.pause}
        </button>
      ) : null}
      {canResumeUnit ? (
        <button type="button" className="button quiet small" disabled={busy} onClick={() => void pauseOrResume("resume")} title={copy.page.resumeStep}>
          <Icon name="play" size={12} /> {copy.shared.resume}
        </button>
      ) : null}
      {canCancelStep ? (
        <button type="button" className="button quiet small" disabled={busy} onClick={() => void cancelStep()} title={copy.page.cancelStepTitle}>
          <Icon name="stop" size={12} /> {copy.page.cancelStepButton}
        </button>
      ) : null}
      {err ? <ErrorNote error={err} /> : null}
    </div>
  );
}

/** Shared SVG directional arrowheads matching DAG edge states (>= 3:1 Light & Dark contrast; UX-RQ-DAG-IA-01). */
function DagArrowDefs({ prefix }: { prefix: string }) {
  return (
    <defs>
      <marker id={`${prefix}-default`} viewBox="0 0 8 8" refX="6.5" refY="4" markerWidth="6" markerHeight="6" orient="auto">
        <path d="M 0 1 L 7 4 L 0 7 z" fill="var(--text-3)" />
      </marker>
      <marker id={`${prefix}-delivered`} viewBox="0 0 8 8" refX="6.5" refY="4" markerWidth="6" markerHeight="6" orient="auto">
        <path d="M 0 1 L 7 4 L 0 7 z" fill="var(--good)" />
      </marker>
      <marker id={`${prefix}-flowing`} viewBox="0 0 8 8" refX="6.5" refY="4" markerWidth="6.5" markerHeight="6.5" orient="auto">
        <path d="M 0 1 L 7 4 L 0 7 z" fill="var(--accent)" />
      </marker>
      <marker id={`${prefix}-active`} viewBox="0 0 8 8" refX="6.5" refY="4" markerWidth="6.5" markerHeight="6.5" orient="auto">
        <path d="M 0 1 L 7 4 L 0 7 z" fill="var(--accent)" />
      </marker>
      <marker id={`${prefix}-planned`} viewBox="0 0 8 8" refX="6.5" refY="4" markerWidth="6" markerHeight="6" orient="auto">
        <path d="M 0 1 L 7 4 L 0 7 z" fill="var(--text-3)" />
      </marker>
    </defs>
  );
}

/** One DAG edge, shared by the plan, sub-plan and team canvases. Barrier-in stems join the horizontal sync rail cleanly
 *  without mid-rail arrowheads; barrier-out and Bezier edges carry crisp directional arrowheads. */
function DagEdge({
  edge,
  prefix,
  highlight = "normal",
}: {
  edge: Pick<ComputedEdge, "d" | "cls" | "kind">;
  prefix: string;
  highlight?: "active" | "dimmed" | "normal";
}) {
  const showArrow = edge.kind !== "barrier-in";
  const markerKey = highlight === "active" ? "active" : (edge.cls || "default");
  const extraCls = highlight === "active" ? " active-path" : highlight === "dimmed" ? " dimmed" : "";
  return (
    <g>
      <path
        d={edge.d}
        className={`task-dag-edge${edge.cls ? ` ${edge.cls}` : ""}${extraCls}`}
        markerEnd={showArrow ? `url(#${prefix}-${markerKey})` : undefined}
      />
      {edge.cls === "flowing" && highlight !== "dimmed" ? (
        <circle className="task-dag-pulse" r={3}>
          <animateMotion dur="1.8s" repeatCount="indefinite" path={edge.d} keyPoints="0;1" keyTimes="0;1" calcMode="spline" keySplines="0.4 0 0.2 1" />
        </circle>
      ) : null}
    </g>
  );
}

/** Graceful centered vertical trunk connecting rounded collector & distributor rails on many-to-many merges (UX-RQ-DAG-IA-02). */
function DagBarrierRail({
  rail,
  highlight = "normal",
}: {
  rail: ComputedBarrierRail;
  highlight?: "active" | "dimmed" | "normal";
}) {
  const extraCls = highlight === "active" ? " active-path" : highlight === "dimmed" ? " dimmed" : "";
  return (
    <g data-dag-barrier-rail={rail.key}>
      <path
        d={rail.d}
        className={`task-dag-rail${rail.cls ? ` ${rail.cls}` : ""}${extraCls}`}
      />
    </g>
  );
}

/** Interactive 190px-node layered DAG with Stage Barrier Rails, port spreading, path highlight, and sub-plan/team drill-down. */
function TaskDagCanvas({
  task,
  steps,
  units,
  usage,
  conversation,
  selectedStep,
  rosterNames,
  onSelect,
  onDrill,
}: {
  task: TaskRecord;
  steps: readonly TaskStep[];
  units: readonly Unit[];
  usage: ConversationUsage | undefined;
  conversation: string;
  selectedStep: string | undefined;
  rosterNames: ReadonlyMap<string, string>;
  onSelect(stepId: string): void;
  onDrill(view: DrillView): void;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const graph = useMemo(() => ordered(steps), [steps]);
  const hasParallelStages = useMemo(() => graph.layers.some((layer) => layer.length > 1), [graph.layers]);
  const indexById = useMemo(() => new Map(steps.map((s, i) => [s.id, i + 1])), [steps]);
  const taskStatus = statusOfTask(task, units);
  const [hoveredStep, setHoveredStep] = useState<string>();

  const toneById = useMemo(() => {
    const map = new Map<string, NodeTone>();
    for (const s of steps) {
      map.set(s.id, nodeToneOf(s, units.filter((u) => u.step === s.id), taskStatus, task.review_blocker));
    }
    return map;
  }, [steps, units, taskStatus]);

  const focusStep = hoveredStep ?? (hasParallelStages ? selectedStep : undefined);
  const subgraph = useMemo(() => connectedSubgraph(focusStep, graph.edges), [focusStep, graph.edges]);
  const pathFilterActive = Boolean(focusStep && graph.edges.length > 0);

  const [geometry, setGeometry] = useState<{ edges: ComputedEdge[]; rails: ComputedBarrierRail[] }>({ edges: [], rails: [] });
  const shapeKey = useMemo(
    () => `${task.id}:${task.revision}:${graph.layers.map((l) => l.map((s) => s.id).join(",")).join("/")}:${[...toneById.entries()].map(([k, v]) => `${k}=${v}`).join("|")}:${units.map((u) => `${u.name}:${u.plans.length}:${u.team?.stages.length ?? 0}`).join(",")}`,
    [task.id, task.revision, graph.layers, toneById, units],
  );

  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => {
      const origin = el.getBoundingClientRect();
      const boxes = new Map<string, DagBox>(
        [...el.querySelectorAll<HTMLElement>("[data-dag-step]")].map((n) => [n.dataset.dagStep!, n.getBoundingClientRect()]),
      );
      const specs: DagEdgeSpec[] = graph.edges.map(({ from, to }) => {
        const fromTone = toneById.get(from);
        const toTone = toneById.get(to);
        const flowing = (fromTone === "delivered" || fromTone === "partial") && toTone === "working";
        const delivered = (fromTone === "delivered" || fromTone === "partial") && (toTone === "delivered" || toTone === "partial");
        const planned = !flowing && !delivered && toTone === "planned";
        return { from, to, cls: flowing ? "flowing" : delivered ? "delivered" : planned ? "planned" : "" };
      });
      const next = computeDagGeometry(
        graph.layers.map((layer) => layer.map((s) => s.id)),
        specs,
        boxes,
        origin,
      );
      setGeometry((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    for (const node of el.querySelectorAll<HTMLElement>("[data-dag-step]")) ro.observe(node);
    return () => ro.disconnect();
  }, [shapeKey, graph.edges, graph.layers, toneById]);

  const edgeHighlight = (edge: ComputedEdge): "active" | "dimmed" | "normal" => {
    if (!pathFilterActive) return "normal";
    if (edge.kind === "orthogonal") {
      return subgraph.activeEdgeKeys.has(edge.key) ? "active" : "dimmed";
    }
    const rail = geometry.rails.find((r) => r.key === edge.railKey);
    if (!rail) return "normal";
    if (edge.kind === "barrier-in") {
      const active = subgraph.activeNodes.has(edge.from) && rail.toIds.some((t) => subgraph.activeEdgeKeys.has(`${edge.from}>${t}`));
      return active ? "active" : "dimmed";
    }
    const active = subgraph.activeNodes.has(edge.to) && rail.fromIds.some((f) => subgraph.activeEdgeKeys.has(`${f}>${edge.to}`));
    return active ? "active" : "dimmed";
  };

  const railHighlight = (rail: ComputedBarrierRail): "active" | "dimmed" | "normal" => {
    if (!pathFilterActive) return "normal";
    const anyActive = rail.fromIds.some((f) => rail.toIds.some((t) => subgraph.activeEdgeKeys.has(`${f}>${t}`)));
    return anyActive ? "active" : "dimmed";
  };

  const miniStepTone = (s: PlanStep): string =>
    s.status === "delivered" ? "delivered" : s.status === "partial" ? "partial" : s.status === "running" ? "working" : s.status === "blocked" ? "blocked" : "";

  return (
    <div className="task-dag-scroll" aria-label={copy.page.dependencyGraph}>
      <div className="task-dag-stage" ref={stageRef} data-has-parallel={hasParallelStages ? "true" : "false"}>
        <svg className="task-dag-svg" aria-hidden="true">
          <DagArrowDefs prefix="dag-main" />
          {geometry.rails.map((rail) => (
            <DagBarrierRail key={rail.key} rail={rail} highlight={railHighlight(rail)} />
          ))}
          {geometry.edges.map((edge) => (
            <DagEdge key={edge.key} edge={edge} prefix="dag-main" highlight={edgeHighlight(edge)} />
          ))}
        </svg>
        {graph.layers.map((layer, depth) => (
          <div key={depth} className="task-dag-stage-group" data-dag-stage={depth + 1}>
            {hasParallelStages ? (
              <div className={`task-dag-stage-head${layer.length > 1 ? " parallel" : ""}`}>
                <span>{layer.length > 1 ? copy.page.stageParallel(depth + 1, layer.length) : copy.page.stageSingle(depth + 1)}</span>
              </div>
            ) : null}
            <div className="task-dag-layer">
              {layer.map((step, posInLayer) => {
                const stepUnits = units.filter((u) => u.step === step.id);
                const latest = stepUnits.at(-1);
                const tone = toneById.get(step.id) ?? "planned";
                const num = indexById.get(step.id) ?? 1;
                const displayTitle = localizePlanStepTitle(step);
                const stepBadge = hasParallelStages
                  ? layer.length > 1
                    ? copy.page.stageBranch(depth + 1, String.fromCharCode(65 + posInLayer))
                    : copy.page.stageSingle(depth + 1)
                  : copy.shared.step(num);
                const isSelected = selectedStep === step.id;
                const isOnPath = pathFilterActive && subgraph.activeNodes.has(step.id);
                const isDimmed = pathFilterActive && !isOnPath;
                const tok = latest ? unitTokenTotals(latest, usage) : undefined;
                const meas = tone === "working" ? measurableStepProgress(latest) : undefined;
                const subSteps = latest ? latest.plans.flatMap((p) => p.steps).filter((s) => s.status !== "dropped") : [];
                const subDone = subSteps.filter((s) => finished(s.status)).length;
                const teamStages = latest?.team?.stages ?? [];
                const hasSubPlan = Boolean(latest && subSteps.length > 0);
                const hasTeam = Boolean(latest && teamStages.length > 0);
                const doerText = latest
                  ? workerName(latest)
                  : step.assignee?.kind === "agent"
                    ? localizeAgentName(step.assignee.agent, rosterNames.get(step.assignee.agent) ?? copy.doer.specialist)
                    : step.assignee?.kind === "team"
                      ? copy.doer.team
                      : step.assignee?.kind === "study"
                        ? copy.doer.study
                        : copy.doer.assistant;

                return (
                  <div
                    key={step.id}
                    data-dag-step={step.id}
                    className={`task-dag-node ${tone}${isSelected ? " selected" : ""}${isOnPath ? " on-path" : ""}${isDimmed ? " dimmed" : ""}`}
                    onMouseEnter={() => setHoveredStep(step.id)}
                    onMouseLeave={() => setHoveredStep((prev) => (prev === step.id ? undefined : prev))}
                  >
                    <button
                      type="button"
                      className="task-dag-select-btn"
                      aria-pressed={isSelected}
                      onClick={() => onSelect(step.id)}
                    >
                      <div className="task-dag-node-top">
                        <span className="task-dag-step-num" title={step.revision > 1 ? copy.page.revised(step.revision) : undefined}>{stepBadge}</span>
                        <span className="row" style={{ gap: 4 }}>
                          {tone === "working" ? <RunningRing size={13} /> : <span className={`task-stepper-dot ${tone}`} title={NODE_TONE_LABEL[tone]} />}
                        </span>
                      </div>
                      <div className="task-dag-node-title" title={displayTitle}>{displayTitle}</div>
                      <div className="task-dag-node-doer" title={doerText}>
                        {latest ? <WorkFace unit={latest} owner={conversation} size={16} /> : <Icon name="person" size={13} />}
                        <span>{doerText}</span>
                      </div>
                      {tone === "stale" ? <span className="task-dag-node-tag">{copy.tones.toRedo}</span> : null}
                      {meas && !hasSubPlan && !hasTeam ? <div className="faint" style={{ fontSize: "0.6875rem" }}>{meas.label}</div> : null}
                    </button>

                    {/* Micro team or sub-plan progress bar + crisp breadcrumb drill-down triggers (shows both if a Team lead also has a sub-plan) */}
                    {(hasTeam || hasSubPlan) && latest ? (
                      <div className="task-dag-sub-preview">
                        {hasTeam ? (
                          <>
                            <div className="task-dag-mini-segs" aria-hidden="true">
                              {teamStages.map((st, idx) => (
                                <span key={st.name || idx} className={`task-dag-mini-seg ${st.settled ? "delivered" : "working"}`} />
                              ))}
                            </div>
                            <button
                              type="button"
                              className="task-dag-drill-trigger"
                              onClick={() => onDrill({ kind: "team", stepId: step.id, stepNumber: num, stepTitle: displayTitle, unitName: latest.name })}
                            >
                              <span>{copy.page.teamStages(teamStages.length)}</span>
                              <span aria-hidden="true">→</span>
                            </button>
                          </>
                        ) : null}
                        {hasSubPlan ? (
                          <>
                            {!hasTeam ? (
                              <div className="task-dag-mini-segs" aria-hidden="true">
                                {subSteps.slice(0, 10).map((s, sIdx) => {
                                  const segTone = tone === "partial" && sIdx === Math.min(subSteps.length, 10) - 1 && miniStepTone(s) === "delivered" ? "partial" : miniStepTone(s);
                                  return <span key={s.id} className={`task-dag-mini-seg ${segTone}`} />;
                                })}
                              </div>
                            ) : null}
                            <button
                              type="button"
                              className="task-dag-drill-trigger"
                              onClick={() => onDrill({ kind: "subplan", stepId: step.id, stepNumber: num, stepTitle: displayTitle, unitName: latest.name })}
                            >
                              <span>{copy.page.subPlanProgress(subDone, subSteps.length)}{tone === "partial" ? copy.page.partialMark : ""}</span>
                              <span aria-hidden="true">→</span>
                            </button>
                          </>
                        ) : null}
                      </div>
                    ) : null}

                    <div className="task-dag-node-stats">
                      <span>{NODE_TONE_LABEL[tone]}</span>
                      <span>{tok ? formatTokens(tok.tokens) : stepUnits.length > 1 ? copy.page.runs(stepUnits.length) : ""}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </div>
      <div className="task-dag-legend" aria-hidden="true">
        <span className="task-dag-legend-item"><span className="task-stepper-dot delivered" /> {common.states.delivered}</span>
        <span className="task-dag-legend-item"><span className="task-stepper-dot working" /> {common.states.working}</span>
        <span className="task-dag-legend-item"><span className="task-stepper-dot needs_you" /> {common.states.needsYou}</span>
        <span className="task-dag-legend-item"><span className="task-stepper-dot planned" /> {copy.tones.planned}</span>
        {graph.edges.length > 0 ? <span className="task-dag-legend-item"><span className="task-dag-legend-flow" /> {copy.page.handoff}</span> : null}
      </div>
    </div>
  );
}

/** Drilled-in Sub-Plan DAG Canvas: live-updating 190px layered DAG synced with the Right Pane Sub-step inspector. */
function SubPlanDagCanvas({
  drill,
  unit,
  selectedSubId,
  onSelectSub,
  onBack,
  onReply,
}: {
  drill: Extract<DrillView, { kind: "subplan" }>;
  unit: Unit;
  selectedSubId: string | undefined;
  onSelectSub(id: string): void;
  onBack(): void;
  onReply(target: ReplyTarget): void;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const subPlan = unit.plans.at(-1);
  const kept = useMemo(() => (subPlan ? subPlan.steps.filter((s) => s.status !== "dropped") : []), [subPlan]);
  const graph = useMemo(() => ordered(kept), [kept]);
  const indexById = useMemo(() => new Map(kept.map((s, i) => [s.id, i + 1])), [kept]);
  const [geometry, setGeometry] = useState<{ edges: ComputedEdge[]; rails: ComputedBarrierRail[] }>({ edges: [], rails: [] });
  const selectedSub = kept.find((s) => s.id === selectedSubId) ?? kept.find((s) => s.status === "blocked" || s.status === "running") ?? kept[0];

  const toneOf = (s: PlanStep): NodeTone =>
    s.status === "delivered" ? "delivered"
    : s.status === "partial" ? "partial"
    : s.status === "running" ? "working"
    : s.status === "blocked" ? "blocked"
    : s.status === "stale" ? "stale"
    : "planned";

  const shapeKey = useMemo(
    () => `${unit.name}:${subPlan?.revision ?? 0}:${kept.map((s) => `${s.id}:${s.status}`).join("|")}`,
    [unit.name, subPlan?.revision, kept],
  );

  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => {
      const origin = el.getBoundingClientRect();
      const boxes = new Map<string, DagBox>(
        [...el.querySelectorAll<HTMLElement>("[data-sub-step]")].map((n) => [n.dataset.subStep!, n.getBoundingClientRect()]),
      );
      const byId = new Map(kept.map((s) => [s.id, toneOf(s)]));
      const specs: DagEdgeSpec[] = graph.edges.map(({ from, to }) => {
        const fromTone = byId.get(from);
        const toTone = byId.get(to);
        const flowing = (fromTone === "delivered" || fromTone === "partial") && toTone === "working";
        const delivered = (fromTone === "delivered" || fromTone === "partial") && (toTone === "delivered" || toTone === "partial");
        const planned = !flowing && !delivered && toTone === "planned";
        return { from, to, cls: flowing ? "flowing" : delivered ? "delivered" : planned ? "planned" : "" };
      });
      const next = computeDagGeometry(
        graph.layers.map((layer) => layer.map((s) => s.id)),
        specs,
        boxes,
        origin,
      );
      setGeometry((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    for (const node of el.querySelectorAll<HTMLElement>("[data-sub-step]")) ro.observe(node);
    return () => ro.disconnect();
  }, [shapeKey, graph.edges, graph.layers, kept]);

  return (
    <>
      <div className="task-dag-drill-bar" role="navigation" aria-label={copy.page.subPlanCrumb}>
        <div className="task-dag-drill-crumbs">
          <button type="button" className="task-dag-drill-back" onClick={onBack}>
            {copy.page.mainPlan}
          </button>
          <span className="faint" aria-hidden="true">/</span>
          <strong style={{ fontSize: "0.78125rem" }}>{copy.shared.stepTitled(drill.stepNumber, drill.stepTitle)}</strong>
          {subPlan && subPlan.revision > 1 ? <span className="task-rev-pill">{copy.page.subPlanRevision(subPlan.revision)}</span> : null}
        </div>
        <span className="task-dag-drill-hint">Esc</span>
      </div>
      <div className="task-dag-scroll" aria-label={copy.page.subPlanGraph}>
        {subPlan?.goal ? (
          <div className="faint" style={{ textAlign: "center", fontSize: "0.78125rem", marginBottom: 16 }}>
            {subPlan.goal}
          </div>
        ) : null}
        <div className="task-dag-stage" ref={stageRef}>
          <svg className="task-dag-svg" aria-hidden="true">
            <DagArrowDefs prefix="dag-sub" />
            {geometry.rails.map((rail) => (
              <DagBarrierRail key={rail.key} rail={rail} />
            ))}
            {geometry.edges.map((edge) => (
              <DagEdge key={edge.key} edge={edge} prefix="dag-sub" />
            ))}
          </svg>
          {graph.layers.map((layer, depth) => (
            <div key={depth} className="task-dag-layer">
              {layer.map((step) => {
                const tone = toneOf(step);
                const num = indexById.get(step.id) ?? 1;
                const isSel = selectedSub?.id === step.id;
                const displayTitle = localizePlanStepTitle(step);
                return (
                  <div
                    key={step.id}
                    role="button"
                    tabIndex={0}
                    data-sub-step={step.id}
                    aria-pressed={isSel}
                    className={`task-dag-node ${tone}${isSel ? " selected" : ""}`}
                    onClick={() => onSelectSub(step.id)}
                    onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onSelectSub(step.id); } }}
                  >
                    <div className="task-dag-node-top">
                      <span className="task-dag-step-num">{copy.page.subStep(num)}</span>
                      {tone === "working" ? <RunningRing size={13} /> : <span className={`task-stepper-dot ${tone}`} />}
                    </div>
                    <div className="task-dag-node-title" title={displayTitle}>{displayTitle}</div>
                    {step.delivery?.summary ? (
                      <div className="faint" style={{ fontSize: "0.6875rem", display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", overflow: "hidden" }}>
                        {step.delivery.summary}
                      </div>
                    ) : null}
                    <div className="task-dag-node-stats">
                      <span>{NODE_TONE_LABEL[tone]}</span>
                      <button
                        type="button"
                        className="link-button"
                        style={{ fontSize: "0.6875rem" }}
                        onClick={(e) => {
                          e.stopPropagation();
                          onReply({ stepId: drill.stepId, stepTitle: drill.stepTitle, path: [unit.name], unitTitle: `${drill.stepTitle} › ${displayTitle}` });
                        }}
                      >
                        {copy.shared.reply}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      </div>
    </>
  );
}

/** Drilled-in Team Stage DAG Canvas: stages as horizontal layers of 190px member cards with winner highlight. */
function TeamDagCanvas({
  drill,
  unit,
  onBack,
  onReply,
}: {
  drill: Extract<DrillView, { kind: "team" }>;
  unit: Unit;
  onBack(): void;
  onReply(target: ReplyTarget): void;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const team = unit.team!;
  const [geometry, setGeometry] = useState<{ edges: ComputedEdge[]; rails: ComputedBarrierRail[] }>({ edges: [], rails: [] });
  const [selectionExpanded, setSelectionExpanded] = useState(false);

  const shapeKey = useMemo(
    () => `${unit.name}:${team.stages.map((st) => `${st.name}:${st.settled}:${st.members.map((m) => `${m.name}:${m.status}`).join(",")}`).join("/")}`,
    [unit.name, team.stages],
  );

  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => {
      const origin = el.getBoundingClientRect();
      const boxes = new Map<string, DagBox>();
      for (const node of el.querySelectorAll<HTMLElement>("[data-team-member]")) {
        boxes.set(node.dataset.teamMember!, node.getBoundingClientRect());
      }
      const selEl = el.querySelector<HTMLElement>("[data-team-selection]");
      if (selEl) boxes.set("__selection__", selEl.getBoundingClientRect());

      const layerIds: string[][] = team.stages.map((st, sIdx) => st.members.map((m) => `${sIdx}:${m.name}`));
      if (selEl) layerIds.push(["__selection__"]);

      const specs: DagEdgeSpec[] = [];
      for (let i = 0; i < team.stages.length - 1; i++) {
        const cur = team.stages[i]!;
        const nxt = team.stages[i + 1]!;
        const cls = cur.settled && !nxt.settled ? "flowing" : cur.settled && nxt.settled ? "delivered" : !cur.settled ? "planned" : "";
        const sameRoster = cur.members.length === nxt.members.length && cur.members.every((m) => nxt.members.some((n) => n.name === m.name));
        if (sameRoster) {
          for (const m of cur.members) {
            specs.push({ from: `${i}:${m.name}`, to: `${i + 1}:${m.name}`, cls });
          }
        } else {
          for (const a of cur.members) {
            for (const b of nxt.members) {
              specs.push({ from: `${i}:${a.name}`, to: `${i + 1}:${b.name}`, cls });
            }
          }
        }
      }
      const lastIdx = team.stages.length - 1;
      const lastStage = team.stages[lastIdx];
      if (selEl && lastStage) {
        const selCls = team.selection?.evaluated ? "delivered" : lastStage.settled ? "flowing" : "planned";
        for (const m of lastStage.members) {
          specs.push({ from: `${lastIdx}:${m.name}`, to: "__selection__", cls: selCls });
        }
      }
      const next = computeDagGeometry(layerIds, specs, boxes, origin);
      setGeometry((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [shapeKey, team.stages, team.selection?.evaluated]);

  return (
    <>
      <div className="task-dag-drill-bar" role="navigation" aria-label={copy.page.teamCrumb}>
        <div className="task-dag-drill-crumbs">
          <button type="button" className="task-dag-drill-back" onClick={onBack}>
            {copy.page.mainPlan}
          </button>
          <span className="faint" aria-hidden="true">/</span>
          <strong style={{ fontSize: "0.78125rem" }}>{copy.shared.stepTitled(drill.stepNumber, drill.stepTitle)}</strong>
          <span className="task-rev-pill">{teamPurpose(team.kind).label} · {teamWorkflow(team.topology).label}</span>
        </div>
        <span className="task-dag-drill-hint">Esc</span>
      </div>
      <div className="task-dag-scroll" aria-label={copy.page.teamGraph}>
        <div className="task-dag-stage" ref={stageRef}>
          <svg className="task-dag-svg" aria-hidden="true">
            <DagArrowDefs prefix="dag-team" />
            {geometry.rails.map((rail) => (
              <DagBarrierRail key={rail.key} rail={rail} />
            ))}
            {geometry.edges.map((edge) => (
              <DagEdge key={edge.key} edge={edge} prefix="dag-team" />
            ))}
          </svg>
          {team.stages.map((stage, sIdx) => (
            <div key={stage.name || sIdx} className="stack" style={{ alignItems: "center", gap: 24, zIndex: 1 }}>
              <span className="task-team-stage-label">
                {copy.page.stage(sIdx + 1)}{stage.name ? ` · ${teamStageLabel(stage.name)}` : ""} · {stage.settled ? copy.page.settled : copy.page.active}
              </span>
              <div className="task-dag-layer">
                {stage.members.map((member) => {
                  const isWinner = team.selection?.winner?.name === member.name;
                  const tone: NodeTone =
                    member.status === "running" ? "working"
                    : member.status === "waiting_input" ? "needs_you"
                    : member.status === "done" ? "delivered"
                    : ["failed", "blocked", "timed_out"].includes(member.status) ? "blocked"
                    : "planned";
                  return (
                    <div
                      key={member.name}
                      data-team-member={`${sIdx}:${member.name}`}
                      className={`task-dag-node ${tone}${isWinner ? " winner" : ""}`}
                      style={{ cursor: "default" }}
                    >
                      <div className="task-dag-node-top">
                        <span className="task-dag-step-num">{isWinner ? <span className="task-winner-pill"><Icon name="check" size={10} /> {copy.page.selected}</span> : copy.page.member}</span>
                        {tone === "working" ? <RunningRing size={13} /> : <span className={`task-stepper-dot ${tone}`} />}
                      </div>
                      <div className="task-dag-node-title" title={member.title}>{member.title}</div>
                      <div className="task-dag-node-stats">
                        <span>{humanUnitStatus(member.status)}</span>
                        <span className="row" style={{ gap: 6 }}>
                          {member.studyId ? (
                            <a className="link-button" style={{ fontSize: "0.6875rem" }} {...pageLink({ page: "study", params: { id: member.studyId } })}>{copy.shared.report}</a>
                          ) : null}
                          <button
                            type="button"
                            className="link-button"
                            style={{ fontSize: "0.6875rem" }}
                            onClick={() => onReply({ stepId: drill.stepId, stepTitle: drill.stepTitle, path: [unit.name, member.name], unitTitle: `${drill.stepTitle} › ${member.title}` })}
                          >
                            {copy.shared.reply}
                          </button>
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
          {(team.selection || team.summary) ? (
            <div className="stack" style={{ alignItems: "center", gap: 20, zIndex: 1 }}>
              <span className="task-team-stage-label">
                {copy.page.selectionStage(team.stages.length + 1)}{team.selection?.method ? copy.page.methodParen(selectionMethod(team.selection.method)) : ""}
              </span>
              <div data-team-selection="1" className="task-team-selection-card">
                <div className="row between wrap" style={{ gap: 8 }}>
                  <strong style={{ fontSize: "0.8125rem" }}>
                    {team.selection?.winner ? copy.page.selectedTitle(team.selection.winner.title) : team.selection?.outcome === "no_winner" ? copy.page.noWinner : copy.page.teamSelection}
                  </strong>
                  {team.selection?.winner?.studyId ? (
                    <a className="link-button" style={{ fontSize: "0.75rem" }} {...pageLink({ page: "study", params: { id: team.selection.winner.studyId } })}>
                      {copy.page.openSelected}
                    </a>
                  ) : null}
                </div>
                {team.summary ? (
                  <>
                    <div className={`task-team-selection-body${!selectionExpanded && (team.summary.length > 260 || team.summary.includes("\n")) ? " clamped" : ""}`}>
                      <Markdown text={team.summary} />
                    </div>
                    {team.summary.length > 260 || team.summary.includes("\n") ? (
                      <div className="row" style={{ justifyContent: "flex-start" }}>
                        <button
                          type="button"
                          className="link-button"
                          style={{ fontSize: "0.75rem" }}
                          aria-expanded={selectionExpanded}
                          onClick={() => setSelectionExpanded((v) => !v)}
                        >
                          {selectionExpanded ? copy.page.collapseSummary : copy.page.fullSummary}
                        </button>
                      </div>
                    ) : null}
                  </>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </>
  );
}

/** Main Three-Way Synchronized Task Page (/c/:id/tasks/:task?step=...). */
export function TaskPage({ conversation, taskId, initialStep }: { conversation: string; taskId: string; initialStep?: string }) {
  const work = useLoad(
    get<{ units: Unit[]; plans: TaskRecord[]; question?: PendingQuestion | null; decided?: Unit["decided"] }>(`/api/conversations/${conversation}/work`, 3_000),
    [conversation],
  );
  const outputsRead = useLoad(
    get<{ outputs: ConversationOutput[] }>(`/api/conversations/${conversation}/outputs`, 5_000),
    [conversation, work.value?.units.map((u) => `${u.name}:${u.status}`).join(",")],
  );
  const convsRead = useLoad(get<{ conversations: ConversationSummary[] }>("/api/conversations", 15_000), []);
  const projectsRead = useLoad(get<{ projects: { id: string; name: string }[] }>("/api/projects", 15_000), []);
  const rosterRead = useLoad(get<{ agents: { id: string; name: string }[] }>("/api/agents", 60_000), []);
  const usageRead = useConversationUsage(conversation, [work.value?.units.length, work.value?.plans.length]);
  const convFilesRead = useLoad(
    get<{ files: { path: string; modified: number; submitted: boolean; plan?: string; step?: string; unit?: string }[] }>(`/api/conversations/${conversation}/files`, 10_000),
    [conversation, outputsRead.value?.outputs.length],
  );
  const [drill, setDrill] = useState<DrillView | null>(null);
  const [workingOpen, setWorkingOpen] = useState(false);
  const [zipBusy, setZipBusy] = useState(false);
  const [previewFile, setPreviewFile] = useState<WorkingFileEntry>();

  useEffect(() => {
    if (!drill || previewFile) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (e.key === "Escape" && tag !== "INPUT" && tag !== "TEXTAREA") setDrill(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drill, previewFile]);

  const rosterNames = useMemo(
    () => new Map((rosterRead.value?.agents ?? []).map((a) => [a.id, localizeAgentName(a.id, a.name)])),
    [rosterRead.value],
  );
  const convSummary = convsRead.value?.conversations.find((c) => c.id === conversation);
  const task = work.value?.plans.find((p) => p.id === taskId);
  const units = useMemo(
    () => (work.value?.units ?? []).filter((u) => u.plan === taskId),
    [work.value?.units, taskId],
  );
  const keptSteps = useMemo(() => (task ? orderedSteps(task.steps) : []), [task]);
  const planGraph = useMemo(() => ordered(keptSteps), [keptSteps]);
  const hasParallelStages = useMemo(() => planGraph.layers.some((layer) => layer.length > 1), [planGraph.layers]);
  const skipped = useMemo(() => (task ? skippedSteps(task.steps) : []), [task]);
  const replaced = useMemo(() => (task ? replacedSteps(task.steps) : []), [task]);
  const [showSkipped, setShowSkipped] = useState(false);
  const status = task ? statusOfTask(task, units) : undefined;

  // Poll while any step is running or waiting_input (never while settled or tab hidden).
  const isLive = Boolean(status && !["completed", "completed_with_limits", "cancelled"].includes(status));
  useEffect(() => {
    if (!isLive) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    const start = () => {
      clearInterval(timer);
      if (!document.hidden) timer = setInterval(() => { if (!document.hidden) work.reload(); }, 2500);
    };
    const onVis = () => { start(); if (!document.hidden) work.reload(); };
    document.addEventListener("visibilitychange", onVis);
    start();
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", onVis); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLive, conversation, taskId]);

  // Live worked-for clock ticks ONLY inside the isolated <LiveClock> leaf while a unit is running (DTS-R-UX-10).
  const anyRunning = Boolean(task && task.state === "active" && units.some((u) => u.status === "running"));

  // Selection state synced across Stepper ↔ DAG ↔ Checkpoints & URL ?step=...
  const defaultStepId = useMemo(() => {
    if (initialStep && keptSteps.some((s) => s.id === initialStep)) return initialStep;
    const waiting = units.find((u) => u.question && (u.status === "waiting_input" || u.status === "paused"))?.step;
    if (waiting && keptSteps.some((s) => s.id === waiting)) return waiting;
    const reviewStep = task?.review_blocker?.scope === "step" ? task.review_blocker.step : undefined;
    if (reviewStep && keptSteps.some((s) => s.id === reviewStep)) return reviewStep;
    return keptSteps.find((s) => s.status === "running")?.id
      ?? keptSteps.find((s) => s.status === "blocked" || s.status === "stale")?.id
      ?? keptSteps[0]?.id;
  }, [initialStep, keptSteps, units, task?.review_blocker]);

  const [selectedStep, setSelectedStep] = useState<string | undefined>(defaultStepId);
  useEffect(() => {
    if (!keptSteps.length) return;
    if (!selectedStep || !keptSteps.some((s) => s.id === selectedStep)) {
      if (defaultStepId) setSelectedStep(defaultStepId);
    }
  }, [selectedStep, defaultStepId, keptSteps]);

  // Expanded checkpoints map: working/needs_you open by default; delivered folded by default.
  const [openCheckpoints, setOpenCheckpoints] = useState<Record<string, boolean>>({});
  const isCheckpointOpen = (step: TaskStep, tone: NodeTone) => {
    if (step.id in openCheckpoints) return openCheckpoints[step.id]!;
    return tone === "working" || tone === "needs_you" || tone === "blocked" || step.id === selectedStep;
  };

  // Collapsible Artifacts Strip, Show-All deliverables toggle & Revision History Drawer
  const [artifactsOpen, setArtifactsOpen] = useViewState(`task-page:${conversation}:${taskId}:artifacts`, () => true);
  const [showAllDeliverables, setShowAllDeliverables] = useState(false);
  const [revisionsOpen, setRevisionsOpen] = useState(false);

  // Task-level Pause / Resume / Cancel controls
  const [taskBusy, setTaskBusy] = useState(false);
  const [taskActionErr, setTaskActionErr] = useState<unknown>();

  // Reply Composer state (with removable Task › step reference chip)
  const [replyTarget, setReplyTarget] = useState<ReplyTarget | undefined>();
  const [replyText, setReplyText] = useState("");
  const [sending, setSending] = useState(false);
  const [sendErr, setSendErr] = useState<unknown>();
  const [sendNotice, setSendNotice] = useState<{ text: string; toConversation: boolean }>();
  const replyInputRef = useRef<HTMLTextAreaElement>(null);

  // Reset all Task-scoped local UI state ONLY when switching conversation or taskId (never when ?step= updates inside the same Task).
  useEffect(() => {
    setDrill(null);
    setOpenCheckpoints({});
    setReplyTarget(undefined);
    setReplyText("");
    setSendErr(undefined);
    setSendNotice(undefined);
    setPreviewFile(undefined);
    setRevisionsOpen(false);
    setTaskActionErr(undefined);
    setWorkingOpen(false);
    setShowSkipped(false);
    setSelectedStep(initialStep);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversation, taskId]);
  const controlTask = async (action: "pause" | "resume" | "cancel") => {
    if (!task || taskBusy) return;
    if (action === "cancel" && !(await confirmDialog(copy.page.stopTask(task.goal)))) return;
    setTaskBusy(true);
    setTaskActionErr(undefined);
    try {
      await request("POST", `/api/conversations/${conversation}/plans/${task.id}`, { action });
      work.reload();
      window.dispatchEvent(new Event(CHANGED));
    } catch (failure) {
      setTaskActionErr(failure);
    } finally {
      setTaskBusy(false);
    }
  };

  // Three-way selection handler (Stepper / DAG / Checkpoint)
  const checkpointsScrollRef = useRef<HTMLDivElement>(null);
  const checkpointRefs = useRef(new Map<string, HTMLElement>());
  const selectStep = useCallback((stepId: string, scrollCheckpoint = true) => {
    setSelectedStep(stepId);
    setOpenCheckpoints((prev) => ({ ...prev, [stepId]: true }));
    navigatePath(taskUrl({ kind: "task", conversation, task: taskId, step: stepId }), true);
    if (scrollCheckpoint) {
      requestAnimationFrame(() => {
        const el = checkpointRefs.current.get(stepId);
        if (el) {
          el.scrollIntoView({
            behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
            block: "nearest",
          });
        }
      });
    }
  }, [conversation, taskId]);

  const focusReply = (target: ReplyTarget) => {
    setReplyTarget(target);
    setSendNotice(undefined);
    requestAnimationFrame(() => replyInputRef.current?.focus());
  };

  const sendReply = async () => {
    const body = replyText.trim();
    if (!body || sending || !task) return;
    setSending(true);
    setSendErr(undefined);
    setSendNotice(undefined);
    try {
      // Single authoritative target routing (CX-RA-22-REPLY): display, sending, and receipt share `replyTarget`.
      // Whole-task / cleared replies (`replyTarget === undefined`) NEVER fall back to browsing focus or `keptSteps[0]`,
      // and ordinary step comments NEVER silently hijack a waiting work unit's open question.
      const resolved = resolveTaskReply(task.id, replyTarget);
      if (resolved.lane === "question") {
        await request("POST", `/api/conversations/${conversation}/work/${resolved.unitName}/send`, {
          text: body,
          question_id: resolved.questionId,
        });
        setSendNotice({ text: copy.page.answerSent(resolved.displayTarget), toConversation: false });
      } else {
        await request("POST", `/api/conversations/${conversation}/messages`, {
          text: body,
          requestId: crypto.randomUUID(),
          ...(resolved.reference ? { reference: resolved.reference } : {}),
        });
        setSendNotice({
          text: resolved.displayTarget ? copy.page.sentAbout(resolved.displayTarget) : copy.page.sentAboutTask,
          toConversation: true,
        });
      }
      setReplyText("");
      work.reload();
      window.dispatchEvent(new Event(CHANGED));
    } catch (failure) {
      setSendErr(failure);
    } finally {
      setSending(false);
    }
  };

  const onReplyKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void sendReply();
    }
  };

  const artifacts = useMemo(
    () => (task ? taskArtifacts(task, units, outputsRead.value?.outputs ?? [], conversation) : []),
    [task, units, outputsRead.value?.outputs, conversation],
  );
  const deliverableArtifacts = useMemo(() => artifacts.filter((a) => a.role === "deliverable"), [artifacts]);
  const workingFiles = useMemo<WorkingFileEntry[]>(() => {
    const list: WorkingFileEntry[] = [];
    const seenPaths = new Set<string>();
    const taskUnitNames = new Set(units.map((u) => u.name));
    const multiTaskConv = (work.value?.plans?.length ?? 0) > 1;
    // Exclude files already shown as formal Deliverables so they are never double-listed in Intermediate files.
    for (const deliv of deliverableArtifacts) {
      if (deliv.filePath) seenPaths.add(deliv.filePath);
    }
    for (const item of artifacts.filter((a) => a.role === "process")) {
      if (item.filePath) seenPaths.add(item.filePath);
      const pres = artifactPresentation(item);
      list.push({
        key: item.key,
        title: item.title,
        kind: item.kind,
        subtitle: [item.stepNumber ? copy.shared.step(item.stepNumber) : "", item.revision > 1 ? wave3.task.round(item.revision) : ""].filter(Boolean).join(" · "),
        roleLabel: pres.roleTag === copy.artifact.roles.handoff ? `${pres.kindLabel} · ${copy.artifact.roles.handoff}` : pres.kindLabel,
        tagLabel: pres.kindLabel,
        ...(!item.filePath ? { badgeLabel: pres.badgeText, badgeKind: "text" } : {}),
        ...(item.filePath ? { filePath: item.filePath } : {}),
        ...(item.href ? { href: item.href } : {}),
        ...(item.preview ? { preview: item.fullPreview ?? item.preview } : {}),
      });
    }
    for (const file of convFilesRead.value?.files ?? []) {
      if (file.submitted || seenPaths.has(file.path)) continue;
      // Strict per-Task provenance scoping: never mix another Task's or unowned multi-Task conversation drafts into this Task.
      if (file.plan) {
        if (file.plan !== taskId) continue;
      } else if (file.unit) {
        if (!taskUnitNames.has(file.unit)) continue;
      } else if (multiTaskConv) {
        continue;
      }
      seenPaths.add(file.path);
      list.push({
        key: `working:${file.path}`,
        title: file.path.split("/").at(-1) ?? file.path,
        kind: "file",
        tagLabel: copy.shared.draft,
        subtitle: [file.step ? copy.shared.step(file.step) : "", when(file.modified / 1000, true)].filter(Boolean).join(" · "),
        filePath: file.path,
      });
    }
    return list;
  }, [artifacts, deliverableArtifacts, convFilesRead.value?.files, units, work.value?.plans?.length, taskId]);

  const groupedWorkingFiles = useMemo(() => {
    // Group multi-round rework / versioned intermediate files by logical file stem so the latest version leads
    // cleanly and earlier revisions collapse inside an expandable history slot (zero flat rework clutter).
    const logicalKeyOf = (entry: WorkingFileEntry): string => {
      const base = (entry.filePath?.split("/").at(-1) ?? entry.title).trim().toLowerCase();
      return base
        .replace(/(?:[-_.\s](?:v|r|rev|round|draft|attempt)\d+)(?=\.[a-z0-9]+$|$)/gi, "")
        .replace(/\s+/g, " ");
    };
    const buckets = new Map<string, WorkingFileEntry[]>();
    for (const entry of workingFiles) {
      const k = `${entry.kind}:${logicalKeyOf(entry)}`;
      const existing = buckets.get(k);
      if (existing) existing.push(entry);
      else buckets.set(k, [entry]);
    }
    return [...buckets.values()].map((items) => ({
      current: items[items.length - 1]!,
      earlier: items.slice(0, -1).reverse(),
    }));
  }, [workingFiles]);

  const downloadWorkingZip = async () => {
    if (zipBusy || !workingFiles.length || !task) return;
    setZipBusy(true);
    try {
      // Detect duplicate basenames so files in different subfolders preserve distinguishing path segments in the ZIP.
      const baseCounts = new Map<string, number>();
      for (const wf of workingFiles) {
        const base = wf.title.toLowerCase();
        baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1);
      }
      const entryNameFor = (wf: WorkingFileEntry, ensureExt: boolean): string => {
        const hasDup = (baseCounts.get(wf.title.toLowerCase()) ?? 0) > 1;
        if (hasDup && wf.filePath) {
          const clean = wf.filePath.replace(/^\/+/, "");
          return clean || wf.title;
        }
        return ensureExt && !wf.title.includes(".") ? `${wf.title}.md` : wf.title;
      };
      const entries: ZipEntry[] = [];
      for (const wf of workingFiles) {
        if (wf.filePath) {
          try {
            const loaded = await fetchQuery(get<{ text: string | null }>(`/api/files/content?path=${encodeURIComponent(wf.filePath)}`));
            if (loaded.text !== null) {
              entries.push({ name: entryNameFor(wf, false), content: loaded.text });
              continue;
            }
          } catch {
            // Fall through to summary placeholder if file is unavailable.
          }
        }
        entries.push({
          name: entryNameFor(wf, true),
          content: wf.preview ? `# ${wf.title}\n\n${wf.preview}\n` : `# ${wf.title}\n`,
        });
      }
      const slug = task.goal.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 42) || "task";
      triggerZipDownload(`${slug}-working-files.zip`, entries);
    } finally {
      setZipBusy(false);
    }
  };
  const drillUnit = drill ? units.find((u) => u.name === drill.unitName) : undefined;
  const openConvQuestion = task ? matchingTaskQuestion(work.value?.question, task.id) : undefined;
  const tokens = useMemo(() => taskTokenTotals(units, usageRead.value), [units, usageRead.value]);
  const startedAt = useMemo(() => {
    if (typeof task?.started_at === "number" && task.started_at > 0) {
      return task.started_at > 1e12 ? task.started_at / 1000 : task.started_at;
    }
    const stamps = units.map((u) => u.created).filter((t): t is number => typeof t === "number" && t > 0);
    if (!stamps.length) return undefined;
    const earliest = Math.min(...stamps);
    return earliest > 1e12 ? earliest / 1000 : earliest;
  }, [task?.started_at, units]);
  const endedAt = useMemo(() => {
    if (typeof task?.ended_at === "number" && task.ended_at > 0) {
      return task.ended_at > 1e12 ? task.ended_at / 1000 : task.ended_at;
    }
    return undefined;
  }, [task?.ended_at]);

  const openArtifactItem = (item: TaskArtifactItem, event: MouseEvent) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    // If an adopted file deliverable has no direct filePath, match it to the exact workspace file written in this conversation.
    const slugTokens = item.title.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
    const resolvedFilePath =
      item.filePath
      ?? (item.kind === "file" && slugTokens
        ? (convFilesRead.value?.files ?? []).find((f) => f.path.toLowerCase().includes(slugTokens))?.path
        : undefined);
    const canonicalHref =
      resolvedFilePath
        ? urlOf({ page: "note", params: { path: resolvedFilePath } })
        : item.href;
    const outMatch = item.href?.match(/^\/artifacts\/([^/?#]+)/);
    const outputId = outMatch ? decodeURIComponent(outMatch[1]!) : undefined;
    const bodyPreview = item.fullPreview ?? item.preview;
    const pres = artifactPresentation(item);
    if (outputId || resolvedFilePath || (bodyPreview && item.kind !== "study")) {
      setPreviewFile({
        key: item.key,
        title: item.title,
        subtitle: item.stepNumber ? copy.shared.step(item.stepNumber) : copy.shared.task,
        roleLabel: pres.roleTag === copy.artifact.roles.handoff ? `${pres.kindLabel} · ${copy.artifact.roles.handoff}` : item.role === "deliverable" ? copy.artifact.roles.deliverable : copy.page.workingFile,
        ...(!outputId && !resolvedFilePath ? { badgeLabel: pres.badgeText, badgeKind: "text" } : {}),
        ...(resolvedFilePath ? { filePath: resolvedFilePath } : {}),
        ...(canonicalHref ? { href: canonicalHref } : {}),
        ...(bodyPreview ? { preview: bodyPreview } : {}),
        ...(outputId ? { outputId } : {}),
      });
      return;
    }
    if (canonicalHref) navigatePath(canonicalHref);
  };

  if (work.loading && !work.value) {
    return (
      <div className="task-page" style={{ padding: 28 }}>
        <div className="row faint" role="status"><Spinner /> {copy.page.loading}</div>
      </div>
    );
  }

  if (!task || !status) {
    const missingConv = work.error instanceof ApiError && (work.error.code === "conversation" || work.error.status === 404);
    return (
      <div className="task-page" style={{ padding: 28, gap: 14 }}>
        <ErrorNote error={work.error} />
        <div className="card" style={{ maxWidth: 520 }}>
          <h2 className="card-title">{missingConv ? copy.page.conversationNotFound : copy.page.taskNotFound}</h2>
          <p className="muted">
            {missingConv
              ? copy.page.conversationGone
              : copy.page.taskGone}
          </p>
          <div className="row" style={{ gap: 8 }}>
            {missingConv ? (
              <>
                <a className="button small" {...taskLink({ kind: "all-tasks" })}>{copy.shared.allTasks}</a>
                <a className="button secondary small" {...pageLink({ page: "home", params: {} })}>{common.pages.home}</a>
              </>
            ) : (
              <>
                <a className="button small" {...pageLink({ page: "conversation", params: { id: conversation } })}>{copy.shared.backToConversation}</a>
                <a className="button secondary small" {...taskLink({ kind: "all-tasks" })}>{copy.shared.allTasks}</a>
              </>
            )}
          </div>
        </div>
      </div>
    );
  }

  const deliveredSteps = keptSteps.filter((s) => s.status === "delivered").length;
  const settledTask = ["completed", "completed_with_limits", "cancelled"].includes(status);
  const hasReviewHold = taskHasReviewHold(task);
  const openTaskIssues = Object.values(task.issues ?? {}).filter((issue) => issue.resolution?.state !== "resolved");
  const unstartedIdle = (status === "planned" || status === "blocked") && !hasReviewHold && openTaskIssues.length === 0 && units.length === 0 && deliveredSteps === 0;
  const decisionsMode = DECISION_LABEL[convSummary?.decisions ?? "auto"] ?? copy.page.decisions.auto;
  const projectSummary = convSummary?.project ? projectsRead.value?.projects.find((p) => p.id === convSummary.project) : undefined;

  return (
    <div className="task-page" data-task-page={task.id}>
      {/* ── Header: Back, Title, Status, Revision History, Controls, Metrics, Stepper ── */}
      <header className="task-page-header">
        <div className="task-page-top">
          <div style={{ minWidth: 0, flex: 1 }}>
            <nav className="task-page-crumb" aria-label={copy.page.crumb}>
              {projectSummary ? (
                <>
                  <a className="link-button" {...pageLink({ page: "project", params: { id: projectSummary.id, read: `/c/${conversation}` } })}>
                    ← {projectSummary.name}
                  </a>
                  <span aria-hidden="true">/</span>
                </>
              ) : null}
              <a className="link-button" {...pageLink({ page: "conversation", params: { id: conversation } })}>
                {projectSummary ? "" : "← "}{convSummary?.title ?? common.pages.conversation}
              </a>
              <span aria-hidden="true">/</span>
              <a className="link-button" {...taskLink({ kind: "conversation-tasks", conversation })}>{copy.shared.tasks}</a>
            </nav>
            <div className="row wrap" style={{ gap: 10, marginTop: 4 }}>
              <h1 className="task-page-title" style={{ margin: 0 }}>{task.goal}</h1>
              <TaskStatusBadge status={status} />
              {task.revision > 1 || (task.revisions?.length ?? 0) > 1 ? (
                <button
                  type="button"
                  className="task-rev-pill"
                  aria-expanded={revisionsOpen}
                  onClick={() => setRevisionsOpen((v) => !v)}
                  style={{ cursor: "pointer" }}
                  title={copy.page.revisionHistoryTitle}
                >
                  {copy.page.planRevision(task.revision)} <Icon name="chevron" size={10} />
                </button>
              ) : null}
            </div>
          </div>

          <div className="task-page-controls">
            {!settledTask && !unstartedIdle ? (
              <>
                {task.state === "paused" ? (
                  <button type="button" className="button small" disabled={taskBusy} onClick={() => void controlTask("resume")}>
                    <Icon name="play" size={13} /> {copy.shared.resume}
                  </button>
                ) : (
                  <button type="button" className="button quiet small" disabled={taskBusy} onClick={() => void controlTask("pause")}>
                    <Icon name="pause" size={13} /> {copy.shared.pause}
                  </button>
                )}
                <button type="button" className="button quiet small" disabled={taskBusy} onClick={() => void controlTask("cancel")}>
                  <Icon name="stop" size={13} /> {copy.page.stop}
                </button>
              </>
            ) : null}
          </div>
        </div>

        {taskActionErr ? <ErrorNote error={taskActionErr} /> : null}

        {/* Read-only metrics & decision setting */}
        <div className="task-page-metrics">
          {startedAt ? (
            <span className="task-page-metric">
              <span className="faint">{copy.page.started}</span>
              <strong>{when(startedAt, true)}</strong>
            </span>
          ) : null}
          {endedAt && settledTask ? (
            <span className="task-page-metric">
              <span className="faint">{copy.page.finished}</span>
              <strong>{when(endedAt, true)}</strong>
            </span>
          ) : null}
          <span className="task-page-metric">
            <span className="faint">{copy.page.steps}</span>
            <strong>{copy.shared.deliveredOf(deliveredSteps, keptSteps.length)}</strong>
          </span>
          <LiveClock live={anyRunning}>
            {(now) => {
              const worked = estimateWorkedMs(task, units, now);
              return worked.ms > 0 ? (
                <span className="task-page-metric" title={copy.page.workedTitle}>
                  <span className="faint">{copy.page.worked}</span>
                  <strong>{formatDuration(worked.ms)}</strong>
                </span>
              ) : null;
            }}
          </LiveClock>
          {tokens ? (
            <span className="task-page-metric" title={copy.page.modelUseTitle}>
              <span className="faint">{copy.page.modelUse}</span>
              <strong>{formatTokens(tokens.tokens)}</strong>
            </span>
          ) : null}
          <span className="task-page-metric" title={copy.page.decisionsTitle}>
            <span className="faint">{copy.page.decisionsLabel}</span>
            <strong>{decisionsMode}</strong>
          </span>
          {units.length ? <Faces units={units} owner={conversation} /> : null}
          {hasParallelStages ? (
            <div className="task-step-jumps" role="tablist" aria-label={copy.page.jumpToStage}>
              {planGraph.layers.map((layer, stageIdx) => {
                const doneInStage = layer.filter((s) => s.status === "delivered").length;
                const stageActive = layer.some((s) => s.id === selectedStep);
                const stageTones = layer.map((s) => nodeToneOf(s, units.filter((u) => u.step === s.id), status, task.review_blocker));
                const stageTone: NodeTone =
                  stageTones.includes("working") ? "working"
                  : stageTones.includes("needs_you") ? "needs_you"
                  : stageTones.includes("blocked") ? "blocked"
                  : stageTones.every((t) => t === "delivered") ? "delivered"
                  : stageTones.includes("partial") || stageTones.includes("stale") ? "partial"
                  : "planned";
                const jumpTarget = layer.find((s) => s.id === selectedStep) ?? layer.find((s) => s.status === "running" || s.status === "blocked") ?? layer[0]!;
                return (
                  <button
                    key={stageIdx}
                    type="button"
                    role="tab"
                    aria-selected={stageActive}
                    tabIndex={stageActive || (!selectedStep && stageIdx === 0) ? 0 : -1}
                    className={`task-step-jump ${stageTone}`}
                    title={layer.map((s) => localizePlanStepTitle(s)).join(" · ")}
                    onClick={() => selectStep(jumpTarget.id, true)}
                  >
                    {stageTone === "working" ? <RunningRing size={11} /> : <span className={`task-stepper-dot ${stageTone}`} />}
                    <span>{copy.page.stageJump(stageIdx + 1, doneInStage, layer.length)}</span>
                  </button>
                );
              })}
            </div>
          ) : keptSteps.length > 1 ? (
            <div className="task-step-jumps" role="tablist" aria-label={copy.page.jumpToStep}>
              {keptSteps.map((step, idx) => {
                const tone = nodeToneOf(step, units.filter((u) => u.step === step.id), status, task.review_blocker);
                const active = selectedStep === step.id;
                const displayTitle = localizePlanStepTitle(step);
                return (
                  <button
                    key={step.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    tabIndex={active || (!selectedStep && idx === 0) ? 0 : -1}
                    className={`task-step-jump ${tone}`}
                    title={copy.page.stepJump(idx + 1, displayTitle, NODE_TONE_LABEL[tone])}
                    onClick={() => selectStep(step.id, true)}
                    onKeyDown={(e) => {
                      const next = e.key === "ArrowRight" ? (idx + 1) % keptSteps.length
                        : e.key === "ArrowLeft" ? (idx - 1 + keptSteps.length) % keptSteps.length
                          : e.key === "Home" ? 0
                            : e.key === "End" ? keptSteps.length - 1 : -1;
                      if (next < 0) return;
                      e.preventDefault();
                      const targetStep = keptSteps[next]!;
                      selectStep(targetStep.id, true);
                      const tablist = e.currentTarget.parentElement;
                      (tablist?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next])?.focus();
                    }}
                  >
                    {tone === "working" ? <RunningRing size={11} /> : <span className={`task-stepper-dot ${tone}`} />}
                    <span>{idx + 1}</span>
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>

        {/* Collapsible Plan Revision History Drawer */}
        {revisionsOpen ? (
          <div className="task-revision-drawer" role="region" aria-label={copy.page.revisionHistory}>
            <div className="row between">
              <strong style={{ fontSize: "0.78125rem" }}>{copy.page.revisionsHeading(task.revision)}</strong>
              <button type="button" className="link-button" style={{ fontSize: "0.75rem" }} onClick={() => setRevisionsOpen(false)}>{common.actions.close}</button>
            </div>
            {task.revisions?.length ? (
              task.revisions.map((rev, idx) => (
                <div key={rev.revision} className="task-revision-row">
                  <span className="task-rev-pill">{idx === 0 ? wave3.task.round(rev.revision) : `${wave3.task.round(task.revisions![idx - 1]!.revision)} → ${wave3.task.round(rev.revision)}`}</span>
                  <span>{rev.why || copy.page.planUpdated}</span>
                </div>
              ))
            ) : (
              <div className="faint" style={{ fontSize: "0.75rem" }}>
                {copy.page.revisionLine(task.revision, task.made?.by === "delegation" ? copy.page.singleDelegated : copy.page.setByAssistant)}
              </div>
            )}
          </div>
        ) : null}
      </header>

      {/* ── Three-Way Synchronized Split Body ── */}
      <div className="task-page-split">
        {/* Left Pane: Interactive DAG (with Sub-Plan / Team Drill-Down) + Deliverables & Working Files Pack */}
        <section className="task-left-pane" aria-label={copy.page.graphAndDeliverables}>
          {drill?.kind === "subplan" && drillUnit && drillUnit.plans.some((p) => p.steps.some((s) => s.status !== "dropped")) ? (
            <SubPlanDagCanvas
              drill={drill}
              unit={drillUnit}
              selectedSubId={drill.subStepId}
              onSelectSub={(subStepId) => {
                setDrill((prev) => (prev?.kind === "subplan" ? { ...prev, subStepId } : prev));
                checkpointsScrollRef.current?.scrollTo({ top: 0, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
              }}
              onBack={() => setDrill(null)}
              onReply={focusReply}
            />
          ) : drill?.kind === "team" && drillUnit?.team ? (
            <TeamDagCanvas
              drill={drill}
              unit={drillUnit}
              onBack={() => setDrill(null)}
              onReply={focusReply}
            />
          ) : (
            <TaskDagCanvas
              task={task}
              steps={keptSteps}
              units={units}
              usage={usageRead.value}
              conversation={conversation}
              selectedStep={selectedStep}
              rosterNames={rosterNames}
              onSelect={(stepId) => selectStep(stepId, true)}
              onDrill={(next) => {
                selectStep(next.stepId, false);
                setDrill(next);
                requestAnimationFrame(() => { checkpointsScrollRef.current?.scrollTo({ top: 0, behavior: "auto" }); });
              }}
            />
          )}

          {/* Collapsible Deliverables Strip + Combo-Style Working Files Zip Pack */}
          <div className="task-artifacts-strip" role="region" aria-label={copy.page.deliverablesRegion}>
            <div className="task-artifacts-head">
              <button
                type="button"
                className="task-files-toggle"
                style={{ width: "auto", gap: 6 }}
                aria-expanded={artifactsOpen}
                onClick={() => setArtifactsOpen(!artifactsOpen)}
              >
                <Icon name="file" size={13} />
                <span>{copy.shared.deliverables(deliverableArtifacts.length)}</span>
                <Icon name="chevron" size={11} />
              </button>
            </div>
            {artifactsOpen ? (
              deliverableArtifacts.length ? (
                <>
                  <div className="task-artifacts-grid">
                    {(showAllDeliverables ? deliverableArtifacts : deliverableArtifacts.slice(0, 4)).map((item) => {
                      const pres = artifactPresentation(item);
                      return (
                        <a
                          key={item.key}
                          className="task-artifact-mini"
                          href={item.href ?? (item.filePath ? urlOf({ page: "note", params: { path: item.filePath } }) : "#")}
                          onClick={(e) => openArtifactItem(item, e)}
                          aria-label={`${item.title} — ${wave3.task.openOriginal}`}
                          title={[item.title, item.stepNumber ? copy.shared.step(item.stepNumber) : copy.shared.task, item.preview, wave3.task.openOriginal].filter(Boolean).join(" — ")}
                        >
                          <span className={`task-doc-sheet ${pres.badgeCls}`} aria-hidden="true">
                            <span className="task-doc-sheet-kind">{pres.badgeText}</span>
                            <span className="task-doc-sheet-bars"><i /><i /><i /></span>
                          </span>
                          <span className="task-deliverable-copy">
                            <span className="task-artifact-mini-title">{item.title}</span>
                            {item.preview ? <span className="task-artifact-mini-preview">{item.preview}</span> : null}
                            <span className="task-artifact-mini-foot">
                              <span>{pres.kindLabel}</span>
                              {item.simulated ? <span className="badge warn" style={{ fontSize: "0.625rem" }}>{copy.shared.simulated}</span> : null}
                              <span>{item.stepNumber ? copy.shared.step(item.stepNumber) : copy.shared.task}</span>
                              <span>· {wave3.task.openOriginal}</span>
                            </span>
                          </span>
                        </a>
                      );
                    })}
                  </div>
                  {deliverableArtifacts.length > 4 ? (
                    <button
                      type="button"
                      className="link-button"
                      style={{ fontSize: "0.75rem", marginTop: 6 }}
                      onClick={() => setShowAllDeliverables((v) => !v)}
                    >
                      {showAllDeliverables ? copy.page.showFewer : copy.page.showAll(deliverableArtifacts.length)}
                    </button>
                  ) : null}
                </>
              ) : (
                <div className="faint" style={{ fontSize: "0.75rem", paddingTop: 6 }}>{copy.page.noDeliverables}</div>
              )
            ) : null}

            {/* Intermediate files bundle: collapsed by default, inline preview + one-click .zip download */}
            {workingFiles.length > 0 ? (
              <div className="task-working-pack">
                <div className="task-working-pack-head">
                  <span className="task-working-pack-title">
                    <Icon name="folder" size={13} />
                    <span>{copy.shared.intermediate(workingFiles.length)}</span>
                  </span>
                  <div className="task-working-pack-actions">
                    <button
                      type="button"
                      className="task-working-zip-btn"
                      disabled={zipBusy}
                      onClick={() => void downloadWorkingZip()}
                      title={copy.page.zipTitle}
                    >
                      <Icon name="download" size={12} />
                      <span>{zipBusy ? copy.page.packing : copy.page.downloadZip}</span>
                    </button>
                    <button
                      type="button"
                      className="button quiet small"
                      aria-expanded={workingOpen}
                      onClick={() => setWorkingOpen((v) => !v)}
                    >
                      {workingOpen ? copy.shared.hide : copy.shared.inspect} <Icon name="chevron" size={11} />
                    </button>
                  </div>
                </div>
                {workingOpen ? (
                  <ul className="task-files-list" style={{ marginTop: 0 }}>
                    {groupedWorkingFiles.map(({ current: wf, earlier }) => (
                      <li key={wf.key} className="task-file-row" style={{ flexDirection: earlier.length ? "column" : undefined, alignItems: earlier.length ? "stretch" : undefined }}>
                        <div className="row between" style={{ gap: 8, width: "100%" }}>
                          <button
                            type="button"
                            className="task-file-link"
                            onClick={() => {
                              if (wf.kind === "study" && wf.href) navigatePath(wf.href);
                              else if (wf.filePath || wf.preview) setPreviewFile(wf);
                              else if (wf.href) navigatePath(wf.href);
                            }}
                          >
                            <Icon name={wf.kind === "study" ? "chart" : "file"} size={13} />
                            <span className="task-file-title">{wf.title}</span>
                          </button>
                          <span className="task-file-meta">
                            {wf.subtitle ? <span>{wf.subtitle}</span> : null}
                            {earlier.length ? <span className="badge">{wave3.task.latestVersion}</span> : null}
                            <span className="task-role-tag process">{wf.tagLabel ?? copy.shared.draft}</span>
                          </span>
                        </div>
                        {earlier.length ? (
                          <details style={{ marginTop: 4, paddingLeft: 18 }}>
                            <summary className="faint" style={{ fontSize: "0.71875rem", cursor: "pointer" }}>
                              {wave3.task.earlierVersions(earlier.length)}
                            </summary>
                            <ul className="task-files-list" style={{ marginTop: 4 }}>
                              {earlier.map((oldWf) => (
                                <li key={oldWf.key} className="task-file-row">
                                  <button
                                    type="button"
                                    className="task-file-link faint"
                                    onClick={() => {
                                      if (oldWf.kind === "study" && oldWf.href) navigatePath(oldWf.href);
                                      else if (oldWf.filePath || oldWf.preview) setPreviewFile(oldWf);
                                      else if (oldWf.href) navigatePath(oldWf.href);
                                    }}
                                  >
                                    <Icon name={oldWf.kind === "study" ? "chart" : "file"} size={12} />
                                    <span className="task-file-title">{oldWf.title}</span>
                                  </button>
                                  <span className="task-file-meta">
                                    {oldWf.subtitle ? <span>{oldWf.subtitle}</span> : null}
                                  </span>
                                </li>
                              ))}
                            </ul>
                          </details>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            ) : null}
          </div>
        </section>

        {/* Right Pane: Coordinator Question + Sub-step Inspector (when drilled in) + Checkpoints Timeline + Reply Composer */}
        <section className="task-right-pane" aria-label={copy.page.checkpointsRegion}>
          <div className="task-checkpoints-scroll" ref={checkpointsScrollRef}>
            {/* Top-level coordinator open question (e.g. Plan approval / issue.hold) actionable directly on TaskPage */}
            {openConvQuestion ? (() => {
              const targetStepId =
                openConvQuestion.planStep
                ?? (openConvQuestion.issue ? task.issues?.[openConvQuestion.issue]?.step : undefined);
              const targetIdx = targetStepId ? keptSteps.findIndex((s) => s.id === targetStepId) : -1;
              const qStepContext = targetIdx >= 0 ? copy.shared.stepDot(targetIdx + 1, localizePlanStepTitle(keptSteps[targetIdx]!)) : undefined;
              return (
                <InlineCoordinatorQuestion
                  question={openConvQuestion}
                  conversation={conversation}
                  stepContext={qStepContext}
                  onDone={work.reload}
                />
              );
            })() : null}
            {/* Authoritative mandatory-review / advisor-concern hold or non-blocking advisory note (CX-RA-09) */}
            {!settledTask && (hasReviewHold || task.reviewStatus?.state === "unavailable") ? (
              <ReviewBlockerNotice
                task={task}
                steps={keptSteps}
                onInspectStep={(stepId) => {
                  setDrill(null);
                  setSelectedStep(stepId);
                  setOpenCheckpoints((prev) => ({ ...prev, [stepId]: true }));
                }}
              />
            ) : null}
            <QuantICGovernancePanel task={task} />
            {/* Clear explanation when a drafted plan has not been started yet */}
            {unstartedIdle && !openConvQuestion ? (
              <div className="card" style={{ padding: "10px 14px", margin: 0, fontSize: "0.8125rem" }}>
                <strong>{copy.page.notStartedTitle}</strong>
                <div className="muted" style={{ marginTop: 4 }}>
                  {copy.page.notStartedBody}
                </div>
              </div>
            ) : null}
            {/* Synchronized Selected Sub-step Inspector pinned right at top of Right Pane while drilled into a Sub-plan */}
            {drill?.kind === "subplan" && drillUnit ? (() => {
              const subPlan = drillUnit.plans.at(-1);
              const subKept = subPlan ? subPlan.steps.filter((s) => s.status !== "dropped") : [];
              const activeSub =
                subKept.find((s) => s.id === drill.subStepId)
                ?? subKept.find((s) => s.status === "blocked" || s.status === "running")
                ?? subKept[0];
              if (!activeSub) return null;
              const subNum = subKept.findIndex((s) => s.id === activeSub.id) + 1;
              const subTone: NodeTone =
                activeSub.status === "delivered" ? "delivered"
                : activeSub.status === "partial" ? "partial"
                : activeSub.status === "running" ? "working"
                : activeSub.status === "blocked" ? "blocked"
                : activeSub.status === "stale" ? "stale"
                : "planned";
              return (
                <div className={`task-substep-detail ${subTone}`} style={{ margin: 0, maxWidth: "none" }} role="region" aria-label={copy.page.subStepDetails(subNum)}>
                  <div className="row between wrap" style={{ gap: 8 }}>
                    <div className="row wrap" style={{ gap: 8 }}>
                      <strong style={{ fontSize: "0.84375rem" }}>{copy.page.subStepTitled(subNum, localizePlanStepTitle(activeSub))}</strong>
                      <span className={`task-badge ${subTone === "blocked" ? "bad" : subTone === "delivered" ? "good" : subTone === "partial" || subTone === "stale" ? "warn" : subTone === "working" ? "live" : "quiet"}`}>
                        {NODE_TONE_LABEL[subTone]}
                      </span>
                      {activeSub.revision > 1 ? <span className="task-rev-pill">{wave3.task.round(activeSub.revision)}</span> : null}
                    </div>
                    <button
                      type="button"
                      className="button quiet small"
                      onClick={() => focusReply({ stepId: drill.stepId, stepTitle: drill.stepTitle, path: [drillUnit.name], unitTitle: `${drill.stepTitle} › ${localizePlanStepTitle(activeSub)}` })}
                    >
                      <Icon name="chat" size={12} /> {copy.shared.reply}
                    </button>
                  </div>
                  {activeSub.dependsOn?.length ? (
                    <div className="faint" style={{ fontSize: "0.71875rem" }}>
                      {copy.page.dependsOn(activeSub.dependsOn.map((depId) => {
                        const i = subKept.findIndex((s) => s.id === depId);
                        return i >= 0 ? copy.page.subStepRef(i + 1, localizePlanStepTitle(subKept[i]!)) : depId;
                      }).join(copy.shared.list))}
                    </div>
                  ) : null}
                  {activeSub.delivery?.summary ? (
                    <div className={subTone === "blocked" ? "task-card-reason" : "task-interim-note"}>
                      <Markdown text={activeSub.delivery.summary} />
                    </div>
                  ) : (
                    <div className="faint" style={{ fontSize: "0.78125rem" }}>{copy.page.noSubStepSummary}</div>
                  )}
                </div>
              );
            })() : null}

            {/* Accepted Root Conclusion Banner (conclusion-first when completed) */}
            {task.acceptance?.conclusion ? (() => {
              const observation = task.acceptance.id
                ? task.finalObservations?.find((item) => item.acceptanceId === task.acceptance!.id && item.notes.length > 0)
                : undefined;
              return (
                <div className="card" style={{ padding: "14px 16px", margin: 0 }}>
                  <div className="row between" style={{ marginBottom: 6 }}>
                    <strong style={{ fontSize: "0.8125rem" }}>{copy.page.acceptedConclusion}</strong>
                  </div>
                  <div className="task-card-conclusion"><Markdown text={task.acceptance.conclusion} /></div>
                  {task.acceptance.limitations?.length ? (
                    <div className="task-card-limits" style={{ marginTop: 10 }}>
                      <div className="task-limits-label">{copy.page.limits}</div>
                      <ul className="task-limits-list">
                        {task.acceptance.limitations.map((lim, i) => <li key={i}>{lim}</li>)}
                      </ul>
                    </div>
                  ) : null}
                  {observation ? (
                    <div className="task-interim-note" role="note" data-final-observation={observation.acceptanceId} style={{ marginTop: 10 }}>
                      <div className="faint" style={{ fontSize: "0.71875rem", fontWeight: 500, marginBottom: 4 }}>
                        {copy.page.checkNotes}
                      </div>
                      <ul className="task-limits-list">
                        {observation.notes.map((note, i) => <li key={i}>{note}</li>)}
                      </ul>
                    </div>
                  ) : null}
                </div>
              );
            })() : null}

            {/* Quiet toggle to inspect skipped steps inline (default off) */}
            {skipped.length > 0 ? (
              <div className="row between" style={{ padding: "0 2px" }}>
                <label className="row faint" style={{ gap: 6, fontSize: "0.75rem", cursor: "pointer", userSelect: "none" }}>
                  <input
                    type="checkbox"
                    checked={showSkipped}
                    onChange={(e) => setShowSkipped(e.target.checked)}
                  />
                  <span>{copy.page.showSkipped(skipped.length)}</span>
                </label>
              </div>
            ) : null}

            {/* Calm dashed strikethrough cards for skipped steps when toggled on */}
            {showSkipped && skipped.length > 0 ? (
              <div className="stack" style={{ gap: 8 }} aria-label={copy.card.skippedSteps}>
                {skipped.map((step) => {
                  const stepArts = artifacts.filter((a) => a.stepId === step.id);
                  return (
                    <article
                      key={step.id}
                      className="task-checkpoint"
                      data-skipped-step={step.id}
                      style={{ borderStyle: "dashed", opacity: 0.78, padding: "10px 14px" }}
                    >
                      <div className="row between" style={{ gap: 8 }}>
                        <span className="faint" style={{ fontSize: "0.8125rem", textDecoration: "line-through", fontWeight: 500 }}>
                          {localizePlanStepTitle(step)}
                        </span>
                        <span className="faint" style={{ fontSize: "0.71875rem", flex: "none" }}>{copy.page.skipped}</span>
                      </div>
                      {stepArts.length > 0 ? (
                        <div className="row wrap" style={{ gap: 8, marginTop: 6 }}>
                          {stepArts.map((item) => (
                            <a
                              key={item.key}
                              className="link-button faint"
                              style={{ fontSize: "0.75rem" }}
                              href={item.href ?? "#"}
                              onClick={(e) => openArtifactItem(item, e)}
                            >
                              {copy.artifact.earlierVersion} · {item.title}
                            </a>
                          ))}
                        </div>
                      ) : null}
                    </article>
                  );
                })}
              </div>
            ) : null}

            {/* Selected Step Dependency Context Strip (Upstream -> Current -> Downstream clickable chips; UX-RQ-DAG-IA-01) */}
            {keptSteps.length > 1 && selectedStep ? (() => {
              const curStep = keptSteps.find((s) => s.id === selectedStep) ?? keptSteps[0];
              if (!curStep) return null;
              const upstreamSteps = (curStep.dependsOn ?? [])
                .map((id) => keptSteps.find((s) => s.id === id))
                .filter((s): s is TaskStep => Boolean(s));
              const downstreamSteps = keptSteps.filter((s) => (s.dependsOn ?? []).includes(curStep.id));
              return (
                <div className="task-deps-bar" data-task-deps-bar="true" role="region" aria-label={copy.page.depsCurrent}>
                  <div className="task-deps-row">
                    <span className="task-deps-label">{copy.page.depsUpstream}</span>
                    {upstreamSteps.length > 0 ? upstreamSteps.map((dep) => (
                      <button
                        key={dep.id}
                        type="button"
                        className="task-dep-chip"
                        onClick={() => selectStep(dep.id, true)}
                      >
                        ← {localizePlanStepTitle(dep)}
                      </button>
                    )) : <span className="faint" style={{ fontSize: "0.71875rem" }}>{copy.page.depsEntry}</span>}
                  </div>
                  <div className="task-deps-row">
                    <span className="task-deps-label">{copy.page.depsCurrent}</span>
                    <span className="task-dep-chip current">{localizePlanStepTitle(curStep)}</span>
                  </div>
                  <div className="task-deps-row">
                    <span className="task-deps-label">{copy.page.depsDownstream}</span>
                    {downstreamSteps.length > 0 ? downstreamSteps.map((dep) => (
                      <button
                        key={dep.id}
                        type="button"
                        className="task-dep-chip"
                        onClick={() => selectStep(dep.id, true)}
                      >
                        {localizePlanStepTitle(dep)} →
                      </button>
                    )) : <span className="faint" style={{ fontSize: "0.71875rem" }}>{copy.page.depsTerminal}</span>}
                  </div>
                </div>
              );
            })() : null}

            {/* Checkpoints: Stage-grouped when plan has parallel stages, flat sequence for strictly linear plans */}
            {planGraph.layers.map((layer, stageIdx) => {
              const stageDone = layer.filter((s) => s.status === "delivered").length;
              const renderCheckpointCard = (step: TaskStep, posInLayer: number) => {
                const idx = keptSteps.findIndex((s) => s.id === step.id);
                const stepUnits = units.filter((u) => u.step === step.id);
                const latest = stepUnits.at(-1);
                const tone = nodeToneOf(step, stepUnits, status, task.review_blocker);
                const isSelected = selectedStep === step.id;
                const expanded = isCheckpointOpen(step, tone);
                const waitingFor = waitsFor(step, keptSteps);
                const stepArtifacts = artifacts.filter((a) => a.stepId === step.id);
                const tok = latest ? unitTokenTotals(latest, usageRead.value) : undefined;
                const settledQ = latest ? settledQuestion(latest.decided) : undefined;
                const stepIssues = Object.values(task.issues ?? {}).filter((i) => i.step === step.id && i.resolution?.state !== "resolved");
                const displayTitle = localizePlanStepTitle(step);
                const displayDeliverable = localizePlanStepDeliverable(step);
                const headingPrefix = hasParallelStages
                  ? layer.length > 1
                    ? `${stageIdx + 1}${String.fromCharCode(65 + posInLayer)}. `
                    : `${stageIdx + 1}. `
                  : `${idx + 1}. `;

                return (
                  <article
                    key={step.id}
                    ref={(node) => { if (node) checkpointRefs.current.set(step.id, node); else checkpointRefs.current.delete(step.id); }}
                    className={`task-checkpoint ${tone}${isSelected ? " selected" : ""}`}
                    data-checkpoint-step={step.id}
                  >
                    <button
                      type="button"
                      className="task-checkpoint-head"
                      aria-expanded={expanded}
                      onClick={() => {
                        selectStep(step.id, false);
                        setOpenCheckpoints((prev) => ({ ...prev, [step.id]: !expanded }));
                      }}
                    >
                      <span style={{ flex: "none" }}>
                        {tone === "working" ? <RunningRing size={14} /> : <span className={`task-stepper-dot ${tone}`} style={{ display: "inline-block" }} />}
                      </span>
                      <div className="task-checkpoint-head-copy">
                        <span className="task-checkpoint-title">{headingPrefix}{displayTitle}</span>
                        <span className="task-checkpoint-sub">
                          {NODE_TONE_LABEL[tone]}
                          {latest ? ` · ${workerName(latest)}` : ""}
                          {tok ? ` · ${formatTokens(tok.tokens)}` : ""}
                          {step.revision > 1 ? ` · ${wave3.task.round(step.revision)}` : ""}
                        </span>
                      </div>
                      <Icon name="chevron" size={12} />
                    </button>

                    {expanded ? (
                      <div className="task-checkpoint-body">
                        {/* Planned step waiting on upstream dependencies */}
                        {tone === "planned" && waitingFor.length > 0 ? (
                          <div className="faint" style={{ fontSize: "0.78125rem", paddingTop: 8 }}>
                            {copy.page.waitsFor(waitingFor.map((stepNum) => {
                              const dep = keptSteps[stepNum - 1];
                              return dep ? copy.shared.stepRef(stepNum, localizePlanStepTitle(dep)) : copy.shared.step(stepNum);
                            }).join(copy.shared.list))}
                          </div>
                        ) : null}

                        {/* Step deliverable / check contract */}
                        {displayDeliverable ? (
                          <div className="faint" style={{ fontSize: "0.75rem", paddingTop: 6 }}>
                            <strong>{copy.page.expectedDelivery}</strong> {displayDeliverable}
                          </div>
                        ) : null}

                        {/* Open Questions (Lane 1 deterministic answer/skip; every waiting unit on the step gets its own explicit card) */}
                        {stepUnits
                          .filter((u) => Boolean(u.question) && (u.status === "waiting_input" || u.status === "paused"))
                          .map((qUnit) => (
                            <div key={`${qUnit.name}:${qUnit.question!.id}`} data-question-unit={qUnit.name}>
                              <CheckpointQuestion
                                unit={qUnit}
                                conversation={conversation}
                                stepLabel={
                                  stepUnits.length > 1
                                    ? `${copy.shared.stepDot(idx + 1, displayTitle)} · ${qUnit.title || qUnit.name}`
                                    : copy.shared.stepDot(idx + 1, displayTitle)
                                }
                                onAnswered={work.reload}
                              />
                            </div>
                          ))}

                        {/* Settled question trace */}
                        {settledQ ? (
                          <div className="faint" style={{ fontSize: "0.75rem" }}>
                            <Icon name="ask" size={12} /> {settledQ.lead}{copy.page.leadColon}{settledQ.question} → <strong>{settledQ.choice}</strong>{settledQ.note}
                          </div>
                        ) : null}

                        {/* Step-scoped mandatory independent review hold */}
                        {task.review_blocker?.scope === "step" && task.review_blocker.step === step.id ? (() => {
                          const stepBlocker = reviewBlockerPresentation(task.review_blocker, keptSteps);
                          return (
                            <div
                              className={`task-review-blocker ${stepBlocker.state} compact`}
                              role="status"
                              data-step-review-blocker={step.id}
                            >
                              <div className="task-review-blocker-head">
                                <span className="task-review-blocker-title">
                                  <Icon name={stepBlocker.state === "pending" ? "clock" : "alert"} size={12} />
                                  <strong>{stepBlocker.title}</strong>
                                </span>
                                <span className={`task-review-pill ${stepBlocker.state}`}>{copy.reviewBlocker.stepBlockedTag}</span>
                              </div>
                              <div className="task-review-blocker-meta">
                                <span>{stepBlocker.reviewerLabel}</span>
                                {stepBlocker.noUserActionLabel ? (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span>{stepBlocker.noUserActionLabel}</span>
                                  </>
                                ) : null}
                              </div>
                              {stepBlocker.reason ? (
                                <div className="task-review-blocker-reason">{stepBlocker.reason}</div>
                              ) : null}
                            </div>
                          );
                        })() : null}

                        {/* Open step issues */}
                        {stepIssues.map((issue) => (
                          <div key={issue.id} className="task-card-reason">
                            <strong>{copy.page.blocked}</strong> {issue.summary}
                          </div>
                        ))}

                        {/* Delivered summary (omitted when identical to the single-step Accepted conclusion directly above) */}
                        {(() => {
                          const rawSummary = step.delivery?.summary || (latest?.status === "done" ? latest.summary : undefined);
                          if (!rawSummary) return null;
                          if (keptSteps.length === 1 && task.acceptance?.conclusion && rawSummary.trim() === task.acceptance.conclusion.trim()) return null;
                          return (
                            <div className="task-interim-note">
                              <Markdown text={rawSummary} />
                            </div>
                          );
                        })()}

                        {/* Study report shortcut */}
                        {latest?.studyId && latest.studyKind !== "learning" ? (
                          <div>
                            <a className="button secondary small" {...pageLink({ page: "study", params: { id: latest.studyId } })}>
                              <Icon name="chart" size={13} /> {copy.page.openReport}
                            </a>
                          </div>
                        ) : null}

                        {/* Compact Team / Sub-plan summary (1 step = 1 clean checkpoint; graph drill-down on the left) */}
                        {latest?.team ? (
                          <div className="task-interim-note">
                            <div className="row between wrap" style={{ gap: 8 }}>
                              <span>
                                <strong>{teamPurpose(latest.team.kind).label}</strong> · {copy.page.stages(latest.team.stages.length)}
                                {latest.team.selection?.winner ? ` · ${copy.page.selectedTitle(latest.team.selection.winner.title)}` : ""}
                              </span>
                              <button
                                type="button"
                                className="link-button"
                                style={{ fontSize: "0.75rem" }}
                                onClick={() => setDrill({ kind: "team", stepId: step.id, stepNumber: idx + 1, stepTitle: displayTitle, unitName: latest.name })}
                              >
                                {copy.page.inspectTeam}
                              </button>
                            </div>
                            <details className="more" style={{ marginTop: 6 }}>
                              <summary style={{ fontSize: "0.75rem" }}>{copy.page.memberList}</summary>
                              <TeamDrilldown
                                unit={latest}
                                step={step}
                                onReplySub={(path, label) => focusReply({ stepId: step.id, stepTitle: displayTitle, path, unitTitle: label })}
                              />
                            </details>
                          </div>
                        ) : null}

                        {latest && (latest.plans.some((p) => p.steps.some((s) => s.status !== "dropped")) || (latest.children ?? []).some((c) => !c.member)) ? (
                          <div className="task-interim-note">
                            {latest.plans.some((p) => p.steps.some((s) => s.status !== "dropped")) ? (
                              <div className="row between wrap" style={{ gap: 8, marginBottom: 4 }}>
                                <span>
                                  <strong>{copy.page.subPlan}</strong> · {copy.page.completedOf(latest.plans.flatMap((p) => p.steps).filter((s) => s.status !== "dropped" && finished(s.status)).length, latest.plans.flatMap((p) => p.steps).filter((s) => s.status !== "dropped").length)}
                                </span>
                                <button
                                  type="button"
                                  className="link-button"
                                  style={{ fontSize: "0.75rem" }}
                                  onClick={() => setDrill({ kind: "subplan", stepId: step.id, stepNumber: idx + 1, stepTitle: displayTitle, unitName: latest.name })}
                                >
                                  {copy.page.inspectSubPlan}
                                </button>
                              </div>
                            ) : null}
                            <details className="more">
                              <summary style={{ fontSize: "0.75rem" }}>{copy.page.subStepsAndUnits}</summary>
                              <SubPlanDrilldown
                                unit={latest}
                                step={step}
                                onReplySub={(path, label) => focusReply({ stepId: step.id, stepTitle: displayTitle, path, unitTitle: label })}
                              />
                            </details>
                          </div>
                        ) : null}

                        {/* Step artifacts */}
                        {stepArtifacts.length ? (
                          <ul className="task-files-list" style={{ marginTop: 2 }}>
                            {stepArtifacts.map((item) => {
                              const pres = artifactPresentation(item);
                              return (
                                <li key={item.key} className="task-file-row">
                                  <a className="task-file-link" href={item.href ?? "#"} onClick={(e) => openArtifactItem(item, e)}>
                                    <Icon name={item.kind === "study" ? "chart" : "file"} size={13} />
                                    <span className="task-file-title">{item.title}</span>
                                  </a>
                                  <span className="task-file-meta">
                                    <span className={`task-role-tag ${item.role}`}>{item.role === "deliverable" ? copy.artifact.roles.deliverable : pres.kindLabel}</span>
                                    {item.revision > 1 ? <span>{wave3.task.round(item.revision)}</span> : null}
                                  </span>
                                </li>
                              );
                            })}
                          </ul>
                        ) : null}

                        {/* Live / recorded actions stream (always visible for active steps, collapsible for delivered) */}
                        {latest ? (
                          tone === "delivered" || tone === "partial" ? (
                            <details className="more" style={{ marginTop: 2 }}>
                              <summary style={{ fontSize: "0.75rem" }}>{copy.page.viewActions}</summary>
                              <StepActions unit={latest} live={false} />
                            </details>
                          ) : (
                            <StepActions unit={latest} live={tone === "working" || tone === "needs_you"} />
                          )
                        ) : null}

                        {/* Checkpoint Footer: Step controls + Reply addressing this step */}
                        <div className="task-checkpoint-actions">
                          <StepControls task={task} step={step} stepUnit={latest} conversation={conversation} onChanged={work.reload} />
                          <button
                            type="button"
                            className="button quiet small"
                            onClick={() => focusReply({ stepId: step.id, stepTitle: displayTitle, path: [] })}
                          >
                            <Icon name="chat" size={12} /> {copy.shared.reply}
                          </button>
                        </div>
                      </div>
                    ) : null}
                  </article>
                );
              };

              if (!hasParallelStages) {
                return layer.map((step, pos) => renderCheckpointCard(step, pos));
              }
              return (
                <div key={stageIdx} className="task-stage-group" data-checkpoint-stage={stageIdx + 1}>
                  <div className="task-stage-group-head">
                    <span>{copy.page.stageGroupHeading(stageIdx + 1, layer.length > 1, stageDone, layer.length)}</span>
                  </div>
                  {layer.map((step, pos) => renderCheckpointCard(step, pos))}
                </div>
              );
            })}

            {/* Adjusted (Replaced) Steps Folded at Bottom (skipped steps live inline above; DTS-R-UX-09) */}
            {replaced.length ? (
              <details className="more" style={{ padding: "8px 12px" }}>
                <summary className="faint" style={{ fontSize: "0.75rem" }}>
                  {copy.page.adjustedSteps(replaced.length)}
                </summary>
                <div className="stack" style={{ gap: 6, marginTop: 8 }}>
                  {replaced.map((step) => (
                    <div key={step.id} className="faint" style={{ fontSize: "0.75rem" }}>
                      {localizePlanStepTitle(step)}
                    </div>
                  ))}
                </div>
              </details>
            ) : null}
          </div>

          {/* ── Bottom Reply Composer with Task › Step Reference Chip (§231.6) ── */}
          <div className="task-reply-bar">
            <div className="row wrap" style={{ gap: 6 }}>
              {replyTarget ? (
                <span className="task-ref-chip">
                  <Icon name="plan" size={12} />
                  <span>
                    {[task.goal, ...(replyTarget.unitTitle ? replyTarget.unitTitle.split(" › ") : [replyTarget.stepTitle])]
                      .map((s) => s.trim())
                      .filter((s, i, arr) => s && (i === 0 || s !== arr[i - 1]))
                      .join(" › ")}
                  </span>
                  <button type="button" aria-label={copy.page.clearReference} title={copy.page.replyWhole} onClick={() => setReplyTarget(undefined)}>
                    <Icon name="close" size={11} />
                  </button>
                </span>
              ) : (
                <span className="faint" style={{ fontSize: "0.75rem" }}>
                  {copy.page.replyingWhole}
                </span>
              )}
            </div>
            {sendNotice ? (
              <div className="row wrap faint" style={{ gap: 8, fontSize: "0.75rem" }} role="status">
                <span>{sendNotice.text}</span>
                {sendNotice.toConversation ? (
                  <a className="link-button" style={{ fontSize: "0.75rem" }} {...pageLink({ page: "conversation", params: { id: conversation } })}>
                    {copy.page.viewInConversation}
                  </a>
                ) : null}
              </div>
            ) : null}
            {sendErr ? <ErrorNote error={sendErr} /> : null}
            <div className="task-reply-input-row">
              <textarea
                ref={replyInputRef}
                rows={1}
                value={replyText}
                aria-label={copy.page.replyLabel}
                placeholder={replyTarget ? copy.page.replyAbout(replyTarget.unitTitle ?? replyTarget.stepTitle) : copy.page.replyPlaceholder}
                onChange={(e) => setReplyText(e.target.value)}
                onKeyDown={onReplyKey}
              />
              <button
                type="button"
                className="send"
                disabled={sending || !replyText.trim()}
                onClick={() => void sendReply()}
                title={copy.page.send}
                aria-label={copy.page.send}
              >
                {sending ? <Spinner /> : <Icon name="arrow" size={16} />}
              </button>
            </div>
          </div>
        </section>
      </div>
      {previewFile ? <WorkingFilePreviewModal file={previewFile} onClose={() => setPreviewFile(undefined)} /> : null}
    </div>
  );
}
