// What a conversation shows besides prose and results: drafts to confirm, work in progress in plain words, plans,
// automatic research, and the steps behind an answer folded away. Results are output cards and records are chips
// (OutputCard.tsx, ui/chips.tsx; platform design §46.5).

import { useEffect, useReducer, useRef, useState } from "react";
import { checkTarget, type PageTarget } from "../../../src/shared/pages.ts";
import { CHANGED, domainAffectedBy, follow, get, keep, type PlanStep, request, type Unit } from "../api.ts";
import type { Organization } from "../agents/Organization.tsx";
import { Candidate, notesOf, type Proposal } from "../assets/Assets.tsx";
import { CAPABILITY, SKILL } from "../assets/content.ts";
import { navigate, pageLink, useNavigator } from "../router.ts";
import { Icon } from "../ui/icons.tsx";
import { ErrorNote, Spinner, TableViewport, useLoad } from "../ui/kit.tsx";
import { number, percent, points, probability, signedNumber } from "../ui/numbers.ts";
import { lookedBy, sellTaxLabel, slippageText } from "../ui/names.ts";
import { aheadIn, type Draft as AutoDraft, QuestionSetup, type QuestionDraft, ResearchDetails, Setup, type Status as AutoStatus } from "../strategies/Improvement.tsx";
import { researchOutcomeLabel } from "../strategies/researchReading.ts";
import { type ActionKind, actionRuns, workState, type WorkState } from "../../../src/shared/work-view.ts";
import { countUnrecoveredToolFailures } from "../../../src/shared/turn-verification.ts";
import { Markdown } from "./Markdown.tsx";
import { OutputCard, showUnit, useConversationOutputs } from "./OutputCard.tsx";
import { WorkRow } from "./Work.tsx";
import { type Block, type ConversationViewState, type ModelMessage, conversationWorking, emptyTimeline, items, reduce } from "./model.ts";
import { useViewState } from "../ui/viewState.ts";
import { modelTrouble } from "../../../src/shared/model-errors.ts";
import { usePageReadingPosition } from "../ui/usePageReadingPosition.ts";
import { useVisible } from "../ui/useVisible.ts";
import { NEEDS } from "../ui/states.ts";
import { stepAbout, stepFailure } from "./stepReading.ts";
import { useHoldReading } from "../ui/motion.ts";
import { WorkFigure } from "./WorkFigure.tsx";
import type { ConversationActor } from "./workAppearance.ts";
import "./process-live.css";
import { tookText } from "./turnTime.ts";
import { wave3 } from "../i18n/wave3.ts";
import { HIDDEN_TOOLS, toolLabel } from "./toolLabels.ts";
import { common } from "../i18n/common.ts";
import { conversation as words } from "../i18n/conversation.ts";

const copy = words.cards;

function resultText(result: Extract<ModelMessage, { role: "toolResult" }> | undefined) {
  return (result?.content ?? []).flatMap((block: Block) => (block.type === "text" ? [block.text] : [])).join("");
}

/** What a tool returned, read as an object; undefined for a failure or plain text. */
export function resultValue(result: Extract<ModelMessage, { role: "toolResult" }> | undefined): Record<string, any> | undefined {
  return result && !result.isError ? parse(resultText(result)) : undefined;
}

function parse(text: string): Record<string, any> | undefined {
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === "object" ? (value as Record<string, any>) : undefined;
  } catch {
    return undefined;
  }
}

/** One step in words (§143): what it did and what it was about; a failure says why on the row. Opening it shows the
 * call as recorded, under its own heading, for a reader who wants the raw arguments and result. */
export function ToolRow({ call, result, running }: { call: Extract<Block, { type: "toolCall" }>; result?: Extract<ModelMessage, { role: "toolResult" }>; running?: string }) {
  const [open, setOpen] = useState(false);
  const failed = result?.isError;
  const about = stepAbout(call.arguments);
  const failure = failed ? stepFailure(resultText(result)) : undefined;
  return (
    <div className="tool-step">
      <button type="button" className="tool-row" aria-expanded={open} onClick={() => setOpen(!open)}>
        {result ? <Icon name={failed ? "close" : "check"} size={14} /> : <span className="spinner" style={{ width: 12, height: 12 }} />}
        <span className="tool-words">
          <span className={failed ? "error-text" : "tool-label"}>{toolLabel(call.name)}{failed ? copy.failed : ""}</span>
          {about ? <span className="tool-about">{about}</span> : null}
        </span>
        <Icon name="chevron" size={12} />
      </button>
      {failure ? <p className="tool-failure">{failure}</p> : null}
      {open ? (
        <div className="tool-record">
          <span className="tool-record-title">{copy.technicalRecord}</span>
          <div className="tool-detail">
            {`${copy.arguments} ${JSON.stringify(call.arguments, null, 2)}\n\n${result ? resultText(result).slice(0, 6000) : (running ?? copy.running)}`}
          </div>
        </div>
      ) : null}
    </div>
  );
}

export type ProcessStep = { kind: "text"; text: string } | { kind: "tool"; call: Extract<Block, { type: "toolCall" }>; result?: Extract<ModelMessage, { role: "toolResult" }>; running?: string };

/** The steps behind an answer, folded: a count when done, the current step in plain words while working. */
const ACTION: Record<ActionKind, { icon: string; label: string; word: string }> = {
  data: { icon: "database", ...copy.actions.data },
  read: { icon: "eye", ...copy.actions.read },
  compute: { icon: "chart", ...copy.actions.compute },
  write: { icon: "pencil", ...copy.actions.write },
  delegate: { icon: "branch", ...copy.actions.delegate },
  ask: { icon: "ask", ...copy.actions.ask },
  plan: { icon: "plan", ...copy.actions.plan },
  connector: { icon: "link", ...copy.actions.connector },
  deliver: { icon: "file", ...copy.actions.deliver },
  other: { icon: "more", ...copy.actions.other },
};

function ProcessActor({ actor, state, active, portrait = false }: { actor: ConversationActor; state: WorkState; active: boolean; portrait?: boolean }) {
  const element = useRef<HTMLSpanElement>(null);
  const visible = useVisible(element, actor.id);
  return <span ref={element} className={`process-avatar${portrait ? " portrait" : ""}`} data-motion={active && visible && state === "running"} aria-hidden="true"><WorkFigure identity={actor.id} kind="agent" state={state} portrait={portrait} /></span>;
}

/** The same expandable record during live work and settled history. */
/** `took`: how long the settled turn worked, in milliseconds (§157). `writing`: the reply's words are the newest thing,
 * so the head keeps to one line, the height of the settled head that replaces it (§185). */
export function Process({ steps, live, view, identity, actor, actorState = "running", active = true, took, writing = false }: { steps: ProcessStep[]; live?: string; view?: ConversationViewState; identity?: string; actor?: ConversationActor; actorState?: WorkState; active?: boolean; took?: number; writing?: boolean }) {
  const hold = useHoldReading<HTMLButtonElement>();
  const [open, setOpenState] = useState(() => (identity ? view?.disclosures?.get(identity) ?? false : false));
  const setOpen = (next: boolean) => {
    if (view && identity) (view.disclosures ??= new Map()).set(identity, next);
    setOpenState(next);
  };
  const tools = steps.flatMap((step) => (step.kind === "tool" ? [step.call.name] : []));
  // RAQS-U13: Count ONLY unrecovered failures from genuine execution/data/read calls — never count internal
  // clarification/planning/discovery retries (e.g. refused `ask_user` before plan approval) as failed steps.
  const failed = countUnrecoveredToolFailures(
    steps.flatMap((step) =>
      step.kind === "tool"
        ? [{ id: step.call.id, name: step.call.name, arguments: step.call.arguments, isError: step.result?.isError, settled: Boolean(step.result) }]
        : [],
    ),
  );
  if (!steps.length && !live) return null;
  const runs = actionRuns(tools);
  return (
    <div className="process">
      <button ref={hold} type="button" className={`process-head${live && actor ? ` with-actor${writing ? " writing" : ""}` : ""}`} data-live-actor={live ? actor?.id : undefined} aria-expanded={open} onClick={() => setOpen(!open)} title={copy.stepsTitle(runs.length ? copy.stepsList(runs.map((run) => `${ACTION[run.kind].label}${run.count > 1 ? ` ×${run.count}` : ""}`).join(" → ")) : "")}>
        {live && actor ? <ProcessActor actor={actor} state={actorState} active={active} portrait={writing} /> : live ? <span className="spinner" style={{ width: 12, height: 12 }} /> : <Icon name="check" size={13} />}
        <span className="process-caption">{live && actor ? <span className="process-actor-name" title={actor.name}>{actor.name}</span> : null}<span>{live ?? copy.whatItDid}</span>{!live && took ? <span className="process-took" title={copy.tookTitle}>{tookText(took)}</span> : null}</span>
        {failed ? <span className="error-text">{copy.failedSteps(failed)}</span> : null}
        {runs.length ? (
          <span className="action-line" aria-label={runs.map((run) => `${ACTION[run.kind].label}${run.count > 1 ? copy.times(run.count) : ""}`).join(copy.then)}>
            {runs.slice(0, 5).map((run, index) => (
              <span key={index} className={`action-icon ${run.kind}`}>
                <Icon name={ACTION[run.kind].icon} size={12} />
                <span className="action-word">{ACTION[run.kind].word}</span>
                {run.count > 1 ? <span className="action-count">×{run.count}</span> : null}
              </span>
            ))}
            {runs.length > 5 ? <span className="action-count">+{runs.length - 5}</span> : null}
          </span>
        ) : null}
        {steps.length ? <Icon name="chevron" size={12} /> : null}
      </button>
      {open ? (
        <div className="process-body">
          {!steps.length && live ? <p className="faint">{copy.noSteps}</p> : null}
          {steps.map((step, index) =>
            step.kind === "text" ? (
              <div key={index} className="process-note">
                <Markdown text={step.text} />
              </div>
            ) : (
              <ToolRow key={index} call={step.call} result={step.result} running={step.running} />
            ),
          )}
        </div>
      ) : null}
    </div>
  );
}

/** Where a draft stands in its conversation: the latest one awaits review; a later start or draft settles it. */
export type DraftState = { kind: "pending" } | { kind: "superseded" } | { kind: "started"; unit?: string };

/** The choices a study draft fixes, in plain words, and the full brief the study agent receives. */
function DraftFacts({ draft }: { draft: Record<string, any> }) {
  const study = draft.request ?? {};
  const windows = draft.windows ?? {};
  const protocol = study.protocol ?? {};
  // A study of an adopted strategy holds out the latest days since its research as the test both versions run on.
  const improves = draft.improves as { notes?: string[] } | undefined;
  const tax = sellTaxLabel(protocol.sell_tax, protocol.sell_tax_bps);
  // Every cost the study declares is on the card the user confirms, not only the per-side rates (X2).
  const extras = [
    protocol.min_fee > 0 ? (protocol.region === "cn" ? copy.minimumCommissionCny(protocol.min_fee) : copy.minimumCommission(protocol.min_fee)) : "",
    protocol.price_slippage_bps > 0 ? copy.priceSlippage(protocol.price_slippage_bps) : "",
    protocol.impact_cost > 0 ? copy.marketImpact : "",
  ].filter(Boolean);
  const held = Boolean(draft.round || improves);
  return (
    <>
      <dl className="facts compact">
        <dt>{copy.searchPeriod}</dt>
        <dd>
          {copy.range(windows.search_start ?? "", windows.search_end ?? "")}
          {windows.train_end ? copy.earlierTrains : ""}
          {/* What an earlier search start costs belongs with the search. */}
          {improves?.notes?.length ? <div className="draft-warning">{improves.notes.join(" ")}</div> : null}
        </dd>
        <dt>{held ? copy.test : copy.holdout}</dt>
        <dd>
          {copy.keptRange(copy.range(windows.accept_start ?? "", windows.accept_end ?? ""), held ? copy.keptCompared : copy.kept)}
          {draft.holdout_used_by?.length ? (
            <div className="draft-warning">
              {copy.alreadyLooked(lookedBy(draft.holdout_used_by).replace(/^./, (first) => first.toUpperCase()), held ? copy.comparisonHere : copy.finalCheckHere)}
            </div>
          ) : null}
          {/* A strategy's record followed on these days chose nothing, so the check stays a first look (platform design §51). */}
          {draft.holdout_followed?.length ? <div className="faint">{copy.alsoFollowed(lookedBy(draft.holdout_followed))}</div> : null}
        </dd>
        <dt>{copy.costs}</dt>
        <dd>
          {protocol.slippage_tiers?.length ? copy.commissionAndSlippage(protocol.fee_bps ?? 5, slippageText(protocol.slippage_bps ?? 2, protocol.slippage_tiers)) : copy.perSide((protocol.fee_bps ?? 5) + (protocol.slippage_bps ?? 2))} · {tax}
          {extras.length ? ` · ${extras.join(words.listSeparator)}` : ""}
          {held ? copy.asMeasured : ""}
        </dd>
        <dt>{copy.invested}</dt>
        <dd>
          {protocol.portfolio_constraints?.max_investment != null && protocol.portfolio_constraints.max_investment < 1
            ? copy.atMost(Math.round(protocol.portfolio_constraints.max_investment * 100))
            : copy.fullyInvested}
        </dd>
        <dt>{copy.experiments}</dt>
        <dd>{copy.upTo(study.budget?.experiments ?? 12)}</dd>
        <dt>{copy.timeout}</dt>
        <dd>{copy.seconds(study.budget?.wall_seconds ?? 900)}</dd>
      </dl>
      <details className="more">
        <summary>{copy.brief}</summary>
        <div style={{ marginTop: 6 }}><Markdown text={study.objective ?? ""} /></div>
      </details>
    </>
  );
}

/** How a research team works, in words: the shapes a study team can take. */
const TEAM_SHAPES: Record<string, string> = copy.teamShapes;

/** A study or team draft waiting for the user: starting it here admits the exact request the user reviewed, as a study
 * or as the team the draft names, whose members all run under it. Once started, the work's own card carries these
 * choices. While the assistant is still replying it may revise the draft, so it starts only once the reply ends. */
export function DraftCard({ draft, conversation, requestId, replying }: { draft: Record<string, any>; conversation: string; requestId?: string; replying: boolean }) {
  const [error, setError] = useState<unknown>();
  const [starting, setStarting] = useState(false);
  const study = draft.request ?? {};
  const team = draft.team as { title: string; question: string; topology: string; rules?: { name?: string }[] } | undefined;
  const title = team?.title ?? draft.title ?? copy.studyDraft;
  const start = async () => {
    if (!requestId) return;
    setStarting(true);
    setError(undefined);
    try {
      if (team) await request("POST", `/api/conversations/${conversation}/teams`, { requestId, team, request: study });
      else await request("POST", `/api/conversations/${conversation}/work`, { requestId, research: true, title, objective: study.objective, study_request: study });
    } catch (failure) {
      setError(failure);
    } finally {
      setStarting(false);
    }
  };
  return (
    <div className="inline-card">
      <div className="inline-card-head">
        <span className="inline-card-title">{title}</span>
        <span className="badge">{NEEDS.decision}</span>
      </div>
      {team ? (
        <dl className="facts compact">
          <dt>{copy.researchTeam}</dt>
          <dd>{copy.teamShape(TEAM_SHAPES[team.topology] ?? team.topology)}</dd>
          {team.rules?.length ? (
            <>
              <dt>{copy.rulesCompared}</dt>
              <dd>{copy.rules(team.rules.map((rule) => rule.name).join(words.listSeparator))}</dd>
            </>
          ) : null}
        </dl>
      ) : null}
      <DraftFacts draft={draft} />
      <ErrorNote error={error} />
      <div className="row" style={{ marginTop: 12 }}>
        <button className="button small" onClick={start} disabled={starting || replying || !requestId}>
          {starting ? copy.starting : team ? copy.startTeam : copy.startStudy}
        </button>
        {replying ? <span className="faint">{copy.startLater}</span> : null}
      </div>
    </div>
  );
}

/** One piece of background work through its life: status and controls, how far it got in plain words and the choices
 * it started from (folded); once it delivers, the card turns into its result in place (platform design §46.5). */
export function UnitCard({ unit, conversation, draft }: { unit: Unit; conversation: string; draft?: Record<string, any> }) {
  const { byUnit, revisedBy, revealWork, show } = useConversationOutputs();
  const output = unit.status === "done" ? byUnit.get(unit.name) : undefined;
  if (output) return <OutputCard output={output} unit={unit} {...(draft ? { draft } : {})} />;
  const revised = unit.status === "done" ? revisedBy.get(unit.name) : undefined;
  const live = unit.status === "running" || unit.status === "waiting_input";
  const extra = (
    <>
      {live && unit.team ? <TeamProgress team={unit.team} /> : null}
      {draft ? (
        <details className="more">
          <summary>{copy.setup}</summary>
          <DraftFacts draft={draft} />
        </details>
      ) : null}
      {revised ? (
        <div className="faint">
          {copy.laterVersion}{" "}
          <a className="link-button" {...pageLink({ page: "artifact", params: { id: revised.id } })}>
            {revised.title}
          </a>
        </div>
      ) : null}
      {unit.replacedBy ? (
        <div className="faint">
          {copy.laterAttempt}{" "}
          <button className="link-button" aria-label={copy.viewLater(unit.replacedBy.title)} onClick={(event) => showUnit(unit.replacedBy!.name, event.currentTarget, revealWork, show)}>
            {unit.replacedBy.title}
          </button>
        </div>
      ) : null}
      {unit.replaces ? (
        <div className="faint">
          <button className="link-button" onClick={(event) => showUnit(unit.replaces!, event.currentTarget, revealWork, show)}>
            {copy.viewEarlier}
          </button>
        </div>
      ) : null}
    </>
  );
  return (
    <div className={`work-card single ${workState(unit)}`} data-unit={unit.name}>
      <WorkRow unit={unit} conversation={conversation} extra={extra} />
    </div>
  );
}

/** One plan of a conversation; cancelled ones are not shown. */
/** `made`: the Planner made it (platform design §49); `revised` once its caller changed it. */
export type ConversationPlan = { id: string; state: "active" | "paused" | "cancelled"; revision: number; goal: string; steps: PlanStep[]; root?: string; made?: { by: "planner" | "delegation"; revised?: boolean }; task_status?: import("../../../src/shared/task.ts").TaskStatus; acceptance?: { delivery: import("../../../src/shared/task.ts").RootDelivery } | null };

/** Read the existing event snapshots; settled work needs no permanent connection. Controls stay with its owner. */
export function UnitProcess({ id, status, active = true, label = copy.recordedActivity }: { id: string; status: string; active?: boolean; label?: string }) {
  const [timeline, dispatch] = useReducer((state: typeof emptyTimeline, events: any[]) => events.reduce(reduce, state), emptyTimeline);
  const [offline, setOffline] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const viewport = useRef<HTMLDivElement>(null);
  const [scrollTop, rememberScroll] = useViewState(`work-record:${id}:${label}:scroll`, () => 0);
  usePageReadingPosition(viewport, `${id}:${label}`, scrollTop);
  useEffect(() => {
    const node = viewport.current;
    if (!node) return;
    let top = scrollTop;
    const remember = () => { top = node.scrollTop; };
    node.addEventListener("scroll", remember, { passive: true });
    return () => { node.removeEventListener("scroll", remember); rememberScroll(top); };
  }, [id, rememberScroll]);
  const live = ["running", "waiting_input", "paused"].includes(status) || conversationWorking(timeline);
  useEffect(() => {
    setLoaded(false);
    setOffline(false);
    dispatch([{ type: "snapshot", entries: [] }]);
  }, [id]);
  useEffect(() => {
    if (!active) return;
    setOffline(false);
    return follow(`/api/units/${id}/events`, events => { setOffline(false); if (events.some(event => event.type === "snapshot")) setLoaded(true); dispatch(events); }, () => setOffline(true), live ? "poll" : "snapshot");
  }, [id, live, attempt, active]);
  const shown = items(timeline);
  const issues = shown.items.flatMap(item => item.kind === "assistant" && item.error ? [{ id: item.id, error: item.error }] : []);
  const steps: ProcessStep[] = shown.items.flatMap((item) => item.kind === "assistant" ? item.blocks.flatMap((block): ProcessStep[] => block.type === "text" ? [{ kind: "text", text: block.text }] : block.type === "toolCall" && !HIDDEN_TOOLS.has(block.name) ? [{ kind: "tool", call: block, result: shown.results.get(block.id), running: timeline.running[block.id]?.output }] : []) : []);
  const streaming = (timeline.streaming ?? []).flatMap((block) => block.type === "text" ? [block.text] : []).join("");
  return <div ref={viewport} className="stack" role="region" aria-label={label} tabIndex={0} style={{ maxHeight: "45vh", overflow: "auto", marginTop: 10 }}>
    {offline ? <div className="row wrap faint" role="status">{live ? copy.reconnecting : loaded ? copy.recordedNotRefreshed : copy.recordedUnreadable}{!live ? <button className="button secondary small" onClick={() => setAttempt(value => value + 1)}>{copy.retryRecorded}</button> : null}</div> : null}
    {!loaded ? !offline ? <span className="faint" role="status">{copy.loadingRecorded}</span> : null : !steps.length && !streaming ? <span className="faint">{timeline.busy ? copy.preparingNext : copy.noSteps}</span> : null}
    {issues.length ? <details className="more"><summary>{copy.modelIssues(issues.length)}</summary><div className="stack">{issues.map(issue => <div key={issue.id}><span>{words.trouble[modelTrouble(issue.error)]}</span><pre className="audit-text">{issue.error}</pre></div>)}</div></details> : null}
    {steps.map((step, index) => step.kind === "text" ? <Markdown key={index} text={step.text} /> : <ToolRow key={index} call={step.call} result={step.result} running={step.running} />)}
    {streaming ? <Markdown text={streaming} /> : null}
  </div>;
}

const TOPOLOGY: Record<string, string> = copy.topology;

function TeamProgress({ team }: { team: NonNullable<Unit["team"]> }) {
  const stage = team.stages.at(-1);
  return (
    <div className="faint">
      {TOPOLOGY[team.topology] ?? team.topology} · {stage ? copy.stage(team.stages.length, stage.members.map((member) => member.title).join(words.listSeparator), stage.settled ? copy.stageDone : copy.stageRunning) : copy.assigning}
    </div>
  );
}

const RANKED_BY: Record<string, string> = copy.rankedByMetric;

type Lead = { objective: string; sessions: number; lead: number | null; interval_90: [number, number] | null };
/** The first-ranked strategy's lead over a row on their common sessions, with the range 90% of paired resamples support. */
function leadCell(lead: Lead | null | undefined): string {
  if (!lead || lead.lead == null) return "—";
  const value = (x: number) => (lead.objective === "sharpe" ? signedNumber(x) : points(x));
  return `${value(lead.lead)}${lead.interval_90 ? copy.interval(value(lead.interval_90[0]), value(lead.interval_90[1])) : ""}`;
}

function RankingRows({
  ranking,
  paired,
  leads,
}: {
  ranking: { study_id: string; candidate: string; metrics?: Record<string, number | null>; leader_confidence?: number | null; paired?: Lead | null }[];
  paired: boolean;
  leads: boolean;
}) {
  const go = useNavigator();
  return (
    <table className="table comparison-table" style={{ margin: "6px 0" }}>
      <thead>
        <tr>
          <th>{copy.strategy}</th>
          <th className="numeric">{copy.netReturn}</th>
          <th className="numeric">{copy.sharpe}</th>
          <th className="numeric">{copy.maxDrawdown}</th>
          {paired ? <th title={copy.aheadHint}>{copy.aheadIn}</th> : null}
          {leads ? <th title={copy.leadHint}>{copy.lead}</th> : null}
          <th />
        </tr>
      </thead>
      <tbody>
        {ranking.map((row, index) => (
          <tr key={row.study_id} className="clickable" onClick={() => go({ page: "study", params: { id: row.study_id } })}>
            <td>
              <a className="link-button comparison-open" {...pageLink({ page: "study", params: { id: row.study_id } })}>{index + 1}. {row.candidate}</a>
            </td>
            <td className="numeric">{percent(row.metrics?.net_return)}</td>
            <td className="numeric">{number(row.metrics?.sharpe, 2)}</td>
            <td className="numeric">{percent(row.metrics?.max_drawdown)}</td>
            {paired ? <td>{index === 0 ? "—" : row.leader_confidence != null ? copy.ofResamples(percent(row.leader_confidence, 0)) : "—"}</td> : null}
            {leads ? <td>{index === 0 ? "—" : leadCell(row.paired)}</td> : null}
            <td>
              <Icon name="open" size={13} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** A recorded comparison: the ranking on the shared objective, each row opening its study's report, then the trials it
 * counts and the selection-bias estimates. */
export function RankingTable({ value }: { value: Record<string, any> }) {
  const ranking = (value.ranking ?? []) as { study_id: string; candidate: string; metrics?: Record<string, number | null>; objective?: { terms?: { metric: string }[] }; leader_confidence?: number | null; paired?: Lead | null }[];
  const paired = ranking.slice(1).some((row) => row.leader_confidence != null);
  const leads = ranking.slice(1).some((row) => row.paired?.lead != null);
  if (!ranking.length) return null;
  const metric = ranking[0]!.objective?.terms?.[0]?.metric ?? "net_return";
  // The overfitting estimate is recorded with its status and splits; older records kept the number alone.
  const pbo = typeof value.diagnostics?.pbo === "number" ? value.diagnostics.pbo : value.diagnostics?.pbo?.pbo;
  const dsr = value.diagnostics?.dsr?.probability;
  return (
    <>
      <div className="deliverable-title">
        {copy.rankedBy(ranking.length, metric ? RANKED_BY[metric] ?? copy.sharedObjective : copy.sharedObjective)}
      </div>
      <TableViewport label={copy.compared}>
      <RankingRows ranking={ranking} paired={paired} leads={leads} />
      </TableViewport>
      <div className="deliverable-metrics">
        <span>{copy.trials(value.trials ?? "—")}</span>
        {pbo != null ? <span>{copy.overfitting(probability(pbo))}</span> : null}
        {dsr != null ? <span>{copy.deflatedSharpe(probability(dsr))}</span> : null}
      </div>
      {value?.diagnostics?.pbo?.status === "conditional_estimate" || value?.diagnostics?.dsr?.status === "conditional_estimate" ? <span className="faint">{copy.conditional}</span> : null}
      {Array.isArray(value?.limitations) && value.limitations.length ? <div className="comparison-scope" role="note"><span className="section-label">{copy.scope}</span><ul>{value.limitations.map((text: string) => <li key={text}>{text}</li>)}</ul></div> : null}
    </>
  );
}

/** The start of a round of automatic research in its conversation: which round, where it starts and looks, and its
 * whole brief. */
export function RoundBrief({ number, text }: { number: number; text: string }) {
  const line = (prefix: string) => text.split("\n").find((item) => item.startsWith(prefix))?.slice(prefix.length);
  const start = line("Start from: ");
  const direction = line("Direction: ");
  return (
    <div className="round-brief">
      <span className="deliverable-kind">{copy.round(number)}</span>
      {start ? <div>{copy.startsFrom(start.replace(/\.$/, ""))}</div> : null}
      {direction ? <div className="muted">{direction}</div> : null}
      <details>
        <summary className="faint">{copy.roundBrief}</summary>
        <pre className="code-block">{text}</pre>
      </details>
    </div>
  );
}

/** Automatic research the assistant started, or the one under way it reported: where it stands, live. */
export function ImprovementCard({ strategy, draft, onStarted }: { strategy: string | undefined; draft?: QuestionDraft; onStarted?(status:AutoStatus):void }) {
  const loaded = useLoad(get<{ loop: AutoStatus }>(`/api/strategies/${strategy}/improvement`, 5_000), [strategy]);
  const card = useRef<HTMLDivElement>(null), lock = useRef(false);
  const [reader, setReader] = useState({ open: false, top: 0 }), [busy, setBusy] = useState(false), [actionError, setActionError] = useState<unknown>();
  const status = loaded.value?.loop;
  const campaign = status?.campaign;
  const live = Boolean(campaign && ["running", "paused", "finishing"].includes(campaign.state));
  useEffect(() => {
    if (!strategy || !live) return;
    let timer: ReturnType<typeof setInterval> | undefined, visible = false;
    const sync = () => {
      clearInterval(timer); timer = undefined;
      if (!document.hidden && (reader.open || visible)) timer = setInterval(() => {
        if (!Array.from(document.querySelectorAll('dialog[open]')).some(dialog=>!card.current?.contains(dialog))) loaded.reload();
      }, 5000);
    };
    const observer = new IntersectionObserver(entries => { visible = entries.some(entry => entry.isIntersecting); sync(); });
    if (card.current) observer.observe(card.current);
    document.addEventListener("visibilitychange", sync); sync();
    return () => { clearInterval(timer); observer.disconnect(); document.removeEventListener("visibilitychange", sync); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [strategy, live, reader.open]);
  if (!strategy) return null;
  const act = async (run: () => Promise<{loop: AutoStatus}>) => {
    if (lock.current || loaded.error) return;
    lock.current = true; setBusy(true); setActionError(undefined);
    try {
      const receipt = await run();
      if(receipt.loop.strategy !== strategy) throw Error(copy.notThisResearch);
      loaded.set(receipt); loaded.reload();
    } catch(error) { setActionError(error); }
    finally { lock.current = false; setBusy(false); }
  };
  // A question's search (§43.9) is measured against its baseline, proposes nothing, and has no strategy page: it opens
  // its research conversation.
  const question = status?.kind === "question";
  const against = question ? (status?.question?.against ?? copy.baseline) : copy.versionInUse;
  const open = campaign?.rounds.find((round) => round.state !== "settled");
  const text = !campaign
    ? common.states.notStarted
    : live
      ? campaign.state === "finishing"
        ? copy.finishing
        : campaign.state === "paused"
          ? common.states.paused
          : `${open ? copy.roundUnderWay(open.index ?? open.number) : copy.startingNext} · ${copy.backtests(campaign.used.experiments, campaign.settings.experiments)}${campaign.best ? ` · ${copy.bestAhead(aheadIn(campaign.best, question ? (status?.question?.baseline ?? copy.baseline) : copy.versionInUse))}` : ""}`
      : campaign.outcome
        ? researchOutcomeLabel(campaign.outcome.result, status) +
          (campaign.outcome.result === "proposed" && (campaign.outcome.decision ?? "draft") === "draft" ? copy.waitsOnStrategy : "") +
          (campaign.outcome.result === "found" ? copy.yoursToKeep : "")
        : campaign.state;
  return (
    <div ref={card} className="deliverable static research-card">
      <div className="deliverable-head">
        <span className="deliverable-kind">{question ? copy.questionResearch : copy.automaticResearch}</span>
        <Icon name="flask" size={14} />
      </div>
      <div className="deliverable-title">{status?.name ?? copy.automaticResearch}</div>
      <div className="deliverable-verdict">
        {live && !loaded.error ? <span className="dot live" style={{ display: "inline-block", marginRight: 6, color: "var(--accent)" }} /> : null}
        {status ? text : loaded.loading ? copy.readingStatus : copy.statusUnavailable}
      </div>
      <div className="faint">
        {question
          ? copy.measuredAgainst(against)
          : copy.readCampaign}
      </div>
      {loaded.error ? <div className="stack"><span className="faint">{status ? copy.statusNotRefreshed : copy.statusUnreadable}</span><ErrorNote error={loaded.error}/><button className="button secondary small" disabled={loaded.loading} onClick={loaded.reload}>{copy.retryStatus}</button></div> : null}
      <div className="research-card-actions row wrap">
        <button className="button secondary small" disabled={!status} onClick={()=>setReader(previous=>({...previous,open:true}))}>{copy.viewResearch} <Icon name="open" size={12}/></button>
        {status?.conversation ? <a className="link-button" {...pageLink({page:"conversation",params:{id:status.conversation}})}>{copy.researchConversation}</a> : null}
        {!question && status ? <a className="link-button" {...pageLink({page:"strategy",params:{id:strategy,view:"improvement"}})}>{copy.strategyImprovement}</a> : null}
      </div>
      {reader.open && status ? <ResearchDetails status={status} {...(draft?{draft}: {})} onStarted={next=>{keep(get<{loop:AutoStatus}>(`/api/strategies/${next.strategy}/improvement`),{loop:next});if(next.strategy===strategy)loaded.set({loop:next});onStarted?.(next);setReader(previous=>({...previous,top:0}));}} error={loaded.error} actionError={actionError} loading={loaded.loading} busy={busy} onReload={loaded.reload} act={run=>void act(run)} initialTop={reader.top} onClose={top=>setReader({open:false,top})}/> : null}
    </div>
  );
}

/** Automatic research the assistant drafted: the goal, constraints and budget, for the user to confirm and start. */
/** An automatic-research draft: its start form until it is started, then its progress. A later draft of the same
 * subject supersedes it, so an unstarted one shows nothing. */
export function ImprovementDraftCard({ result, scope, superseded = false, repeated = false, startedLine, onStarted }: { result: Extract<ModelMessage, { role: "toolResult" }>; scope: string; superseded?: boolean; repeated?:boolean; startedLine?:string; onStarted(status:AutoStatus):void }) {
  const parsed = wholeResult(result) as (AutoDraft & Partial<QuestionDraft>) | undefined;
  if (parsed?.line) return <QuestionDraftCard draft={parsed as QuestionDraft} scope={scope} superseded={superseded} repeated={repeated} {...(startedLine?{startedLine}:{})} onStarted={onStarted} />;
  const draft = parsed;
  const status = useLoad(get<{ loop: AutoStatus }>(`/api/strategies/${draft?.strategy}/improvement`), [draft?.strategy]);
  const [view, setView] = useViewState<{ started: boolean }>(`${scope}:${draft?.strategy ?? "missing"}:started`, () => ({ started: false }));
  const started = view.started;
  if (!draft?.strategy) return null;
  const campaign = status.value?.loop.campaign;
  const running = campaign && ["running", "paused", "finishing"].includes(campaign.state);
  if (started || running) return repeated ? null : <ImprovementCard strategy={draft.strategy} />;
  if (superseded) return null;
  return (
    <div className="deliverable static">
      <div className="deliverable-head">
        <span className="deliverable-kind">{copy.readyToStart}</span>
      </div>
      <div className="deliverable-title">{draft.name}</div>
      <Setup scope={scope} strategy={draft.strategy} rules={draft.rules} settings={draft.settings} windows={draft.windows} testLooks={draft.test_looks} waiting={draft.waiting} suggested={draft.changes} mode="start" onDone={() => setView({ started: true })} />
    </div>
  );
}

/** Automatic research on a question the assistant drafted (§43.9): what it measures against, the ideas it starts from,
 * where it looks and its budget, for the user to start. */
function QuestionDraftCard({ draft, scope, superseded, repeated, startedLine, onStarted }: { draft: QuestionDraft; scope: string; superseded: boolean; repeated:boolean; startedLine?:string; onStarted(status:AutoStatus):void }) {
  const line = startedLine ?? draft.line;
  const status = useLoad(get<{ loop: AutoStatus }>(`/api/strategies/${line}/improvement`), [line]);
  // A question's research, once started, is shown with its progress and, when it ends, its result.
  if (startedLine || status.value?.loop.campaign) return repeated ? null : <ImprovementCard strategy={line} draft={draft} onStarted={onStarted} />;
  if (superseded) return null;
  return (
    <div className="deliverable static">
      <div className="deliverable-head">
        <span className="deliverable-kind">{copy.questionReady}</span>
      </div>
      <div className="deliverable-title">{draft.name}</div>
      <QuestionSetup scope={scope} draft={draft} onDone={onStarted} />
    </div>
  );
}

export function PageLink({ directive }: { directive: { target: PageTarget; reason?: string } }) {
  let target: PageTarget;
  try {
    target = checkTarget(directive.target.page, directive.target.params);
  } catch {
    return null;
  }
  return (
    <a className="suggestion" style={{ alignSelf: "flex-start" }} {...pageLink(target)}>
      {copy.openPage(common.pages[target.page])}
      {directive.reason ? ` · ${directive.reason}` : ""}
    </a>
  );
}

/** A study or team draft as drafted: the whole result the tool kept for the page, else the text the model saw. */
/** A draft as the tool returned it, for the card that starts it: the full result the page acts on, not the model's
 * shortened view of it. */
function wholeResult(result: Extract<ModelMessage, { role: "toolResult" }> | undefined): Record<string, any> | undefined {
  const whole = result?.details?.result;
  return whole && typeof whole === "object" ? (whole as Record<string, any>) : result ? parse(resultText(result)) : undefined;
}

export function draftOf(result: Extract<ModelMessage, { role: "toolResult" }> | undefined) {
  const value = wholeResult(result);
  return value?.request && value?.windows ? value : undefined;
}

/** SHA-256 of a text, so the same reviewed draft always maps to the same request. */
/** The request id a draft is started under from the page, so the unit it starts can be found again by its origin. */
export async function draftRequestId(draft: Record<string, any>): Promise<string> {
  const buffer = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(draft.request ?? {})));
  return [...new Uint8Array(buffer)].slice(0, 12).map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

type DistillEntry = {
  buildId: string;
  proposalId: string;
  assetId: string;
  kind: "skill" | "agent";
  mode: "new" | "update";
  name: string;
  summary: string;
  rationale: string;
  status: "verifying" | "repairing" | "ready" | "not_offered" | "failed";
  decision?: Proposal["standing"];
  round: number;
  maxRounds: number;
  trials?: { task: string; passed: boolean; reasons: string }[];
  reviewPassed?: boolean;
  error?: string;
};

/** Inline live verification & Proposal card for `capability_propose` in any ordinary conversation. */
export function CapabilityProposalCard({
  conversation,
  call,
  result,
}: {
  conversation: string;
  call: Extract<Block, { type: "toolCall" }>;
  result?: Extract<ModelMessage, { role: "toolResult" }>;
}) {
  const details = (result?.details ?? wholeResult(result) ?? {}) as Partial<{ buildId: string; proposalId: string; assetId: string; kind: "skill" | "agent"; name: string; summary: string }>;
  const buildId = details.buildId;
  const distill = useLoad(get<{ items: Record<string, DistillEntry> }>(`/api/conversations/${encodeURIComponent(conversation)}/distill`), [conversation, Boolean(result)]);
  const proposals = useLoad(get<{ proposals: Proposal[] }>("/api/proposals?state=draft"), [conversation, Boolean(result)]);
  const organization = useLoad(get<Organization>("/api/organization"), []);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<unknown>();
  const [settledDecision, setSettledDecision] = useState<"adopted" | "declined">();
  const [placeChoice, setPlaceChoice] = useState<string>();
  const [grantChoice, setGrantChoice] = useState<string[]>();

  const item = buildId ? distill.value?.items[buildId] : undefined;
  const activeProposalId = item?.proposalId ?? details.proposalId;
  const proposal = (proposals.value?.proposals ?? []).find((entry) => entry.id === activeProposalId);

  const kind = (item?.kind ?? details.kind ?? (call.arguments.kind === "agent" ? "agent" : "skill")) as "skill" | "agent";
  const name = proposal?.asset.name ?? item?.name ?? details.name ?? String(call.arguments.name ?? copy.capability);
  const summary = proposal?.asset.scope ?? item?.summary ?? details.summary ?? String(call.arguments.description ?? "");

  const verifying = !result || !item || item.status === "verifying" || item.status === "repairing" || proposal?.standing === "preparing";

  useEffect(() => {
    if (!verifying) return;
    const timer = setInterval(() => {
      if (document.hidden) return;
      distill.reload();
      proposals.reload();
    }, 2000);
    return () => clearInterval(timer);
  }, [verifying]);

  useEffect(() => {
    const sync = (event: Event) => {
      const domain = (event as CustomEvent<{ domain?: string }>).detail?.domain;
      if (domain && !domainAffectedBy("/api/proposals", domain)) return;
      distill.reload();
      proposals.reload();
    };
    window.addEventListener(CHANGED, sync);
    return () => window.removeEventListener(CHANGED, sync);
  }, []);

  const targetPage = kind === "agent"
    ? (item?.assetId ? { page: "agent" as const, params: { id: item.assetId } } : { page: "agents" as const, params: {} as Record<string, string> })
    : (item?.assetId ? { page: "agents" as const, params: { tab: "skills", skill: item.assetId } } : { page: "agents" as const, params: { tab: "skills" } });

  if (result?.isError) {
    const errText = result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n").trim();
    return (
      <div className="inline-card">
        <div className="inline-card-head">
          <span className="inline-card-title">{name}</span>
          <span className="evolution-chip bad"><Icon name="alert" size={12} /><span>{copy.verificationFailed}</span></span>
        </div>
        {errText ? <div className="faint" style={{ marginTop: 4 }}>{errText}</div> : null}
      </div>
    );
  }

  if (settledDecision === "adopted" || item?.decision === "adopted") {
    const takeBack = async () => {
      if (!activeProposalId || busy) return;
      setBusy(true);
      setActionError(undefined);
      try {
        await request("POST", `/api/proposals/${encodeURIComponent(activeProposalId)}/take-back`, { reason: "Taken back from conversation card" });
        setSettledDecision("declined");
        distill.reload();
        proposals.reload();
        window.dispatchEvent(new Event(CHANGED));
      } catch (failure) {
        setActionError(failure);
      } finally {
        setBusy(false);
      }
    };
    const tryInNew = async () => {
      if (busy) return;
      setBusy(true);
      setActionError(undefined);
      try {
        const created = await request<{ id: string }>("POST", "/api/conversations", {
          title: name,
          ...(kind === "agent" && item?.assetId ? { agent: item.assetId } : {}),
        });
        navigate({ page: "conversation", params: { id: created.id } });
      } catch (failure) {
        setActionError(failure);
      } finally {
        setBusy(false);
      }
    };
    return (
      <div className="inline-card">
        <div className="inline-card-head">
          <span className="inline-card-title">{name}</span>
          <span className="evolution-chip good"><Icon name="check" size={12} /><span>{copy.adopted}</span></span>
        </div>
        {summary ? <div className="muted">{summary}</div> : null}
        <ErrorNote error={actionError} />
        <div className="row wrap" style={{ marginTop: 8, gap: 8 }}>
          <button type="button" className="button small" disabled={busy} onClick={() => void tryInNew()}>
            <Icon name="chat" size={12} /> {wave3.cards.tryInNew}
          </button>
          <a className="button secondary small" {...pageLink(targetPage)}>
            {kind === "agent" ? copy.openWorkbench : copy.openSkill} <Icon name="open" size={12} />
          </a>
          {activeProposalId ? (
            <button type="button" className="button quiet small" disabled={busy} onClick={() => void takeBack()}>
              {wave3.cards.takeBack}
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  if (settledDecision === "declined" || item?.decision === "declined") {
    return (
      <div className="inline-card">
        <div className="inline-card-head">
          <span className="inline-card-title">{name}</span>
          <span className="status quiet">{copy.declined}</span>
        </div>
      </div>
    );
  }

  if (verifying) {
    return (
      <div className="inline-card">
        <div className="inline-card-head">
          <span className="row wrap" style={{ gap: 8, alignItems: "center" }}>
            <span className="inline-card-title">{name}</span>
            <span className="badge">{kind === "agent" ? copy.newAgent : copy.newSkill}</span>
          </span>
          <span className="evolution-chip quiet" role="status">
            <Spinner />
            <span>{item?.status === "repairing" ? copy.repairing(item.round, item.maxRounds) : copy.verifying}</span>
          </span>
        </div>
        {summary ? <div className="muted">{summary}</div> : null}
        <div className="faint" style={{ marginTop: 4 }}>
          {kind === "agent" ? copy.trialsAgent : copy.trialsSkill}{" "}
          <a className="link-button" {...pageLink({ page: "agents", params: kind === "skill" ? { tab: "skills" } : {} })}>{copy.proposedChanges}</a>{copy.sentenceEnd}
        </div>
      </div>
    );
  }

  if (item?.status === "failed" && !proposal) {
    return (
      <div className="inline-card">
        <div className="inline-card-head">
          <span className="inline-card-title">{name}</span>
          <span className="evolution-chip bad"><Icon name="alert" size={12} /><span>{copy.verificationFailed}</span></span>
        </div>
        {item.error ? <div className="faint">{item.error}</div> : null}
      </div>
    );
  }

  if (distill.error || proposals.error) {
    return (
      <div className="inline-card">
        <div className="inline-card-head">
          <span className="inline-card-title">{name}</span>
          <span className="evolution-chip bad"><Icon name="alert" size={12} /><span>{copy.verificationFailed}</span></span>
        </div>
        <ErrorNote error={distill.error ?? proposals.error} />
        <button type="button" className="button secondary small" style={{ marginTop: 6 }} onClick={() => { distill.reload(); proposals.reload(); }}>
          {wave3.cards.retry}
        </button>
      </div>
    );
  }

  if (!proposal) {
    return (
      <div className="inline-card">
        <div className="inline-card-head">
          <span className="inline-card-title">{name}</span>
          <span className="status quiet">{item?.decision ?? wave3.cards.noLongerPending}</span>
        </div>
        {summary ? <div className="muted">{summary}</div> : null}
      </div>
    );
  }

  const needsOrganizationMount = SKILL.has(proposal.asset.kind) && !proposal.parent;
  const waitingForOrg = needsOrganizationMount && !organization.value;

  const root = organization.value?.root;
  const suggested = (proposal.placement?.nodes ?? []).filter((node) => organization.value?.nodes.some((other) => other.id === node));
  const SUGGESTED = "suggested";
  const choice = placeChoice ?? (suggested.length ? SUGGESTED : root);
  const mountNodes = SKILL.has(proposal.asset.kind) && !proposal.parent
    ? (choice === SUGGESTED ? suggested : choice ? [choice] : [])
    : [];
  const isNewMember = proposal.asset.kind === "agent" && !proposal.parent && Boolean(proposal.placement?.nodes.length);
  const askedCaps: string[] = proposal.asset.content.capabilities ?? [];
  const grantedCaps = grantChoice ?? askedCaps;
  const nameOfNode = (id: string) => organization.value?.nodes.find((node) => node.id === id)?.name ?? id;

  const decide = async (approve: boolean, reason?: string) => {
    if (busy || (approve && waitingForOrg)) return;
    setBusy(true);
    setActionError(undefined);
    try {
      await request("POST", `/api/proposals/${encodeURIComponent(proposal.id)}/decide`, {
        approve,
        ...(approve && mountNodes.length ? { mount_on: mountNodes } : {}),
        ...(approve && isNewMember ? { grant: grantedCaps } : {}),
        ...(reason ? { reason } : {}),
      });
      setSettledDecision(approve ? "adopted" : "declined");
      window.dispatchEvent(new Event(CHANGED));
    } catch (failure) {
      setActionError(failure);
    } finally {
      setBusy(false);
    }
  };

  const editProposal = async (patch: { name: string; scope: string; instructions: string; role?: { owns: string[]; notOwns: string[] } }) => {
    setBusy(true);
    setActionError(undefined);
    try {
      await request("POST", `/api/proposals/${encodeURIComponent(proposal.id)}/edit`, patch);
      proposals.reload();
      distill.reload();
      window.dispatchEvent(new Event(CHANGED));
    } catch (failure) {
      setActionError(failure);
      throw failure;
    } finally {
      setBusy(false);
    }
  };

  const trials = item?.trials ?? [];
  const passedTrials = trials.filter((t) => t.passed).length;

  return (
    <div className="inline-card">
      <ErrorNote error={actionError} />
      <Candidate
        item={proposal}
        busy={busy || waitingForOrg}
        notes={proposal.standing === "not_offered" ? notesOf(proposal) : undefined}
        lead={trials.length ? (
          <div className="evolution-evidence">
            <div className="evolution-chips">
              <span className={`evolution-chip ${passedTrials === trials.length ? "good" : "warn"}`}>
                <Icon name={passedTrials === trials.length ? "check" : "alert"} size={12} />
                <span>{copy.passedTrials(passedTrials, trials.length)}</span>
              </span>
            </div>
            <details className="more" style={{ marginTop: 6 }}>
              <summary className="faint" style={{ fontSize: "0.75rem" }}>
                {wave3.cards.inspectSandboxTrials(passedTrials, trials.length)}
              </summary>
              <ul className="steps" style={{ marginTop: 4 }}>
                {trials.map((trial, idx) => (
                  <li key={idx}>
                    <span className={`badge ${trial.passed ? "good" : "bad"}`}>{trial.passed ? wave3.cards.passed : wave3.cards.failed}</span>
                    <span><strong>{trial.task}</strong>{trial.reasons ? ` — ${trial.reasons}` : ""}</span>
                  </li>
                ))}
              </ul>
            </details>
          </div>
        ) : undefined}
        onDecide={(approve, reason) => void decide(approve, reason)}
        onEdit={editProposal}
      >
        {isNewMember && askedCaps.length ? (
          <fieldset className="member-grant">
            <legend className="faint">{copy.mayDo}</legend>
            {askedCaps.map((cap) => (
              <label key={cap} className="row" style={{ gap: 6 }}>
                <input
                  type="checkbox"
                  checked={grantedCaps.includes(cap)}
                  disabled={busy}
                  onChange={(e) => setGrantChoice(e.target.checked ? [...grantedCaps, cap] : grantedCaps.filter((c) => c !== cap))}
                />
                {CAPABILITY[cap] ?? cap}
              </label>
            ))}
          </fieldset>
        ) : null}
        {SKILL.has(proposal.asset.kind) && !proposal.parent && organization.value ? (
          <label className="row faint wrap" style={{ gap: 8 }}>
            {copy.putOn}
            <select className="inspector-select" disabled={busy} value={choice ?? ""} aria-label={copy.placement} onChange={(e) => setPlaceChoice(e.target.value)}>
              {suggested.length ? <option value={SUGGESTED}>{copy.suggested(suggested.map(nameOfNode).join(words.listSeparator))}</option> : null}
              {organization.value.nodes.filter((node) => node.id !== "agent-builder").map((node) => (
                <option key={node.id} value={node.id}>{node.name}</option>
              ))}
            </select>
          </label>
        ) : null}
      </Candidate>
    </div>
  );
}
