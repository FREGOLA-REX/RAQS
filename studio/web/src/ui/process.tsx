// Read the original output.process: stages, records, selection and holdout retain their own evidence boundaries.
import { useState, type ReactNode } from "react";
import { Markdown } from "../chat/Markdown.tsx";
import { teamStageLabel } from "../chat/collaboration.ts";
import { pageLink } from "../router.ts";
import { Icon } from "./icons.tsx";
import { Status } from "./kit.tsx";
import { percent } from "./numbers.ts";
import { formatReadablePreview } from "./readablePreview.ts";
import { useViewState } from "./viewState.ts";
import { processEntryKey, processSummary, roundReading, selectionMethod, selectionReading, type Process, type ProcessEntry, type ProcessTone } from "./processReading.ts";
import "./process.css";
import { ui } from "../i18n/ui.ts";
export { processSummary };
export type { Process };

const copy = ui.process;
const metric = (value: number | null | undefined) => typeof value === "number" && Number.isFinite(value) ? value.toFixed(2) : "—";
const entryKind = { result: { label: copy.entryKind.result, icon: "file" }, review: { label: copy.entryKind.review, icon: "chat" }, revision: { label: copy.entryKind.revision, icon: "pencil" }, verification: { label: copy.entryKind.verification, icon: "check" } };
const ranking = (comparison: string) => () => {
  const target = document.getElementById(`ranking-${comparison}`);
  if (!target) return;
  target.tabIndex = -1;
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: "center", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
};
const report = (study: string) => pageLink({ page: "study", params: { id: study } });

function Holdout({ metrics }: { metrics: Record<string, number | null> | null }) {
  return <div className="process-holdout">
    <span className="process-kicker">{copy.holdoutCheck}</span>
    {metrics ? <dl>
      <div><dt>{copy.afterCostReturn}</dt><dd>{percent(metrics.net_return)}</dd></div>
      <div><dt>{copy.sharpe}</dt><dd>{metric(metrics.sharpe)}</dd></div>
      <div><dt>{copy.maxDrawdown}</dt><dd>{percent(metrics.max_drawdown)}</dd></div>
    </dl> : <p>{copy.figuresUnavailable}</p>}
  </div>;
}

/** Selection is a recorded choice. Its mark never certifies positive returns or a successful holdout. */
export function Selected({ process }: { process: Process }) {
  const team = process?.team;
  if (!team) return null;
  const selection = team.selection, state = selectionReading(selection);
  return <div className={`selected-line process-selection ${state.tone}`} data-selection={selection ? selection.winner ? "selected" : "none" : "unrecorded"}>
    <span className="process-outcome-mark"><Icon name={state.icon} size={16} /></span>
    <div className="process-selection-copy">
      <span className="process-kicker">{state.label}</span>
      {selection?.winner ? <strong>{selection.winner}</strong> : null}
      <span className="process-selection-method">{selection ? selectionMethod(selection.method) : copy.noSelectedResult}</span>
      {selection?.study ? <a className="link-button" {...report(selection.study)}>{copy.openSelectedReport} <Icon name="open" size={12} /></a> : null}
      {selection?.holdout !== undefined ? <Holdout metrics={selection.holdout} /> : null}
    </div>
  </div>;
}

/** Immutable board ids, scoped to their output, keep their reading when a title or order changes. */
function RecordedEntry({ entry, readingKey }: { entry: ProcessEntry; readingKey: string }) {
  const reading = useViewState(readingKey, () => false);
  return <EntryRow entry={entry} reading={reading} />;
}

function EntryRow({ entry, reading }: { entry: Omit<ProcessEntry, "id" | "kind"> & { id?: string; kind?: ProcessEntry["kind"] }; reading?: [boolean, (open: boolean) => void] }) {
  const local = useState(false);
  const [open, setOpen] = reading ?? local;
  const kind = entry.kind ? entryKind[entry.kind] : { label: copy.workRecord, icon: "branch" };
  const opening = formatReadablePreview(entry.text, 160);
  return <details className="checkpoint-entry" data-process-entry={entry.id} open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>
      <span className="process-entry-kind"><Icon name={kind.icon} size={13} />{kind.label}</span>
      <span className="process-entry-copy">
        <strong className="checkpoint-by">{entry.by}</strong>
        {entry.agent ? <span className="process-entry-agent">{entry.agent}</span> : null}
        {entry.about?.length ? <span className="process-entry-relation">{(entry.kind === "review" ? copy.reviews : copy.respondsTo)(entry.about.join(" · "))}</span> : null}
        <span className="process-entry-preview">{opening || copy.noText}</span>
      </span>
      {entry.status && entry.status !== "done" ? <Status value={entry.status} /> : null}
      <Icon name="chevron" size={13} />
    </summary>
    <div className="process-entry-body">
      {entry.text ? <Markdown text={entry.text} /> : <p className="faint">{copy.noTextSentence}</p>}
      {entry.study ? <a className="link-button" {...report(entry.study)}>{copy.openReport} <Icon name="open" size={12} /></a> : null}
    </div>
  </details>;
}

function Step({ mark, tone = "quiet", children }: { mark: ReactNode; tone?: ProcessTone; children: ReactNode }) {
  return <li className={`checkpoint-step ${tone}`}><span className="checkpoint-mark" aria-hidden="true">{mark}</span><div className="checkpoint-content">{children}</div></li>;
}

export function ProcessRail({ process, scope, source = {} }: { process: Process; scope?: string; source?: Record<string, unknown> }) {
  if (!process) return null;
  if (process.rounds) return <ol className="checkpoint-rail" aria-label={copy.roundsLabel}>
    {process.rounds.map(round => {
      const state = roundReading(round, source);
      return <Step key={round.number} mark={<Icon name={state.icon} size={13} />} tone={state.tone}>
        <div className="checkpoint-title"><h4>{copy.round(round.number)}</h4><span data-round-state={round.result}>{state.label}</span></div>
        <p className="checkpoint-direction">{round.direction}</p>
        {round.study ? <a className="link-button" {...report(round.study)}>{copy.openRoundReport} <Icon name="open" size={12} /></a> : null}
      </Step>;
    })}
  </ol>;
  if (process.handed) return <div className="checkpoint-rail" aria-label={copy.delegatedLabel}>{process.handed.map((entry, index) => <EntryRow key={index} entry={entry} />)}</div>;
  const team = process.team;
  if (!team) return null;
  const selection = team.selection, state = selectionReading(selection);
  const generation = (index: number) => team.stages.slice(0, index + 1).filter(stage => stage.name === "generation").length;
  return <ol className="checkpoint-rail" aria-label={copy.teamLabel}>
    {team.stages.map((stage, index) => <Step key={index} mark={index + 1}>
      <div className="checkpoint-title"><h4>{stage.name === "generation" ? copy.generation(generation(index)) : teamStageLabel(stage.name)}</h4><span>{copy.entries(stage.entries.length)}</span></div>
      {stage.ranking ? <div className="process-stage-ranking"><span>{copy.recordedRanking(stage.ranking.join(" → "))}</span>{stage.comparison ? <button className="link-button" onClick={ranking(stage.comparison)}>{copy.viewRanking} <Icon name="open" size={12} /></button> : null}</div> : null}
      {stage.entries.length ? stage.entries.map(entry => scope ? <RecordedEntry key={entry.id} entry={entry} readingKey={processEntryKey(scope, source, entry.id)} /> : <EntryRow key={entry.id} entry={entry} />) : <p className="checkpoint-empty">{copy.noEntries}</p>}
    </Step>)}
    <Step mark={<Icon name={state.icon} size={13} />} tone={state.tone}>
      <div className="checkpoint-title"><h4>{state.label}</h4>{selection ? <span>{selectionMethod(selection.method)}</span> : null}</div>
      {selection?.winner ? <p className="process-selection-name">{selection.winner}</p> : null}
      {selection?.reasons ? <Markdown text={selection.reasons} /> : !selection ? <p className="checkpoint-empty">{copy.noSelectionDecision}</p> : !selection.winner ? <p className="checkpoint-empty">{copy.selectedNoMember}</p> : null}
      {selection?.comparison ? <button className="link-button" onClick={ranking(selection.comparison)}>{copy.viewComparison} <Icon name="open" size={12} /></button> : null}
    </Step>
    {selection?.holdout !== undefined ? <Step mark={<Icon name="chart" size={13} />}><Holdout metrics={selection.holdout} /></Step> : null}
  </ol>;
}
