// Records and files as chips (platform design §46.5): one style for any of them, wherever it shows: its type, its title
// and two or three facts that say what it holds, opening its home (a report its report page, a ranking the output that
// carries it, a file the side reader or its note page, a dataset, factor, strategy or source its own page).

import { type ReactNode, useEffect, useRef, useState } from "react";
import { call, fetchQuery, get, peek } from "../api.ts";
import { pageLink } from "../router.ts";
import type { PageTarget } from "../../../src/shared/pages.ts";
import { Icon } from "./icons.tsx";
import { savedStrategyTarget } from "./reportLocale.ts";
import { clickable, useLoad } from "./kit.tsx";
import { number, percent, probability, signed } from "./numbers.ts";
import { datasetName } from "./sharedText.ts";
import type { Attachment } from "./outputs.tsx";
import { sourceAddress } from "./resourceSource.ts";
import "./learning-result.css";
import {learningCandidates,learningCandidateStatus,learningChangeType,type LearningCandidate,type LearningCandidateView} from "./learningResult.ts";
import { ui } from "../i18n/ui.ts";

const copy = ui.chips;
const types = copy.types;

/** One chip: its type and icon, its title, its facts; a badge (simulated data) and a note under it when needed. */
export function Chip({ type, icon, title, facts = [], badge, note, open, destination, label, elementRef, onFocus, readingFragment }: { type: string; icon: string; title: string; facts?: (string | null | undefined | false)[]; badge?: ReactNode; note?: ReactNode; open?: () => void; destination?: PageTarget; label?: string; elementRef?(element: HTMLElement | null): void; onFocus?(): void; readingFragment?:string }) {
  const shown = facts.filter((fact): fact is string => Boolean(fact));
  const Tag = destination ? "a" : "div";
  const active = Boolean(destination || open);
  return (
    <Tag ref={elementRef} onFocus={onFocus} className={`record-chip${active ? "" : " static"}`} {...(destination ? pageLink(destination,false,readingFragment) : open ? clickable(open) : {})} title={label ?? (active ? copy.open(type.toLowerCase()) : undefined)}>
      <span className="record-chip-type">
        <Icon name={icon} size={12} /> {type}
        {badge}
      </span>
      <span className="record-chip-title">{title}</span>
      {shown.length ? <span className="record-chip-facts">{shown.map((fact, index) => <span key={index}>{fact}</span>)}</span> : null}
      {note}
    </Tag>
  );
}

const Simulated = () => <span className="badge warn">{copy.simulated}</span>;

type ReportSummary = { study_id: string; kind?: string; state: string; title: string | null; narrative: { verdict?: string }; thread?: { versions: { study_id: string; state: string }[]; position: number }; runs?: { nominated: boolean; purpose?: string; metrics?: Record<string, number | null>; account?: { benchmark_return: number | null } }[]; acceptance?: { metrics: Record<string, number | null> } | null; setup?: { data: { simulated: boolean } } };

/** Exact-source proposals, rather than a current asset with the same title or a newer study. */
function useCandidateState(studyId:string,learning:boolean){
  const read=useLoad<LearningCandidateView[]|undefined>(async()=>{
    if(!learning)return undefined;
    const buckets=await Promise.all((["draft","adopted","superseded","rejected"] as const).map(state=>fetchQuery(get<{proposals:LearningCandidate[]}>(`/api/proposals?state=${state}`)).then(value=>value.proposals)));
    return learningCandidates(studyId,buckets);
  },[studyId,learning]);
  const preparing=learning&&(!read.value&&!read.error||read.value?.some(item=>item.standing==='preparing'));
  useEffect(()=>{if(!preparing)return;const timer=setInterval(()=>{if(document.visibilityState==="visible")read.reload();},5000);return()=>clearInterval(timer);},[studyId,learning,preparing]);
  return read;
}

/** A research report: its verdict and the figures it leads with, opening at its newest version. A learning study's
 * report is its candidate, opening where the user decides on it. */
export function ReportChip({ studyId, title, summary = true, expectedKind }: { studyId: string; title?: string; summary?: boolean; expectedKind?:"learning"|"research" }) {
  const element = useRef<HTMLElement | null>(null);
  const [reading, setReading] = useState(() => Boolean(peek(get<ReportSummary>(`/api/studies/${studyId}/report`))));
  useEffect(() => {
    if (reading || !element.current) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) { setReading(true); observer.disconnect(); }
    }, { rootMargin: "300px" });
    observer.observe(element.current);
    return () => observer.disconnect();
  }, [reading]);
  return <div data-study={studyId}><ReadReportChip studyId={studyId} title={title} summary={summary} reading={reading} expectedKind={expectedKind}
    elementRef={node => { element.current = node; }} onFocus={() => setReading(true)} /></div>;
}

function ReadReportChip({ studyId, title, summary, reading, elementRef, onFocus, expectedKind }: { studyId: string; title?: string; summary: boolean; reading: boolean; elementRef(element: HTMLElement | null): void; onFocus(): void; expectedKind?:"learning"|"research" }) {
  const original = useLoad<ReportSummary | undefined>(reading ? get<ReportSummary>(`/api/studies/${studyId}/report`) : async () => undefined, [studyId, reading]);
  const newest = original.value?.kind === "learning" || expectedKind === "learning" ? undefined : original.value?.thread?.versions.slice(original.value.thread.position).filter((version) => version.state === "completed").at(-1)?.study_id;
  const latest = useLoad<ReportSummary | undefined>(newest && newest !== studyId ? get<ReportSummary>(`/api/studies/${newest}/report`) : async () => undefined, [newest]);
  const report = latest.value ?? original.value;
  const learning = (report?.kind ?? expectedKind) === "learning";
  const candidate = useCandidateState(studyId, learning);
  const shownTitle = report?.title ?? title ?? types.study;
  if (learning) {
    const changes=candidate.value??[];
    return <div className="learning-result-cards">
      {candidate.error?<div className="record-read-notice" role="status"><span>{changes.length?copy.statusNotRefreshed:copy.statusNotRead}</span><button className="button secondary small" onClick={candidate.reload}>{copy.retryStatus}</button></div>:null}
      {original.error?<div className="record-read-notice" role="status"><span>{copy.recordNotRefreshed}</span><button className="button secondary small" onClick={original.reload}>{copy.retryRecord}</button></div>:null}
      {changes.length?changes.map(item=>{
        const last=item.reviews?.at(-1),reason=item.taken_back?.reason??(item.standing==='not_offered'?last?.findings.find(finding=>/fail|not/i.test(finding.verdict??''))?.reasons??last?.findings[0]?.reasons:undefined);
        return <div key={item.id} data-proposal={item.id}><Chip elementRef={elementRef} onFocus={onFocus} type={learningChangeType(item.asset?.kind)} icon="spark" title={item.asset?.name??shownTitle} facts={[(candidate.error?copy.lastStatus:copy.currentStatus)(learningCandidateStatus(item))]} note={reason?<span className="record-chip-note">{reason}</span>:null} destination={{page:'agents',params:{tab:'learning'}}} readingFragment={`proposal:${item.id}`}/></div>;
      }):<Chip elementRef={elementRef} onFocus={onFocus} type={types.learningResult} icon="spark" title={shownTitle} facts={[candidate.error?copy.statusUnavailable:candidate.loading?copy.readingStatus:copy.noProposedChange]} destination={{page:'agents',params:{tab:'learning'}}}/>}
      {changes.some(item=>item.conflicted)?<button className="button secondary small" onClick={candidate.reload}>{copy.refreshStatus}</button>:null}
      {summary&&report?.narrative.verdict?<details className="learning-work-record"><summary>{copy.recordedAtTheTime}</summary><p>{report.narrative.verdict}</p></details>:null}
    </div>;
  }
  // The strategy it nominated, or the only one it measured.
  const strategies = report?.runs?.filter((run) => run.purpose !== "factor" && run.metrics) ?? [];
  const nominated = strategies.find((run) => run.nominated) ?? (strategies.length === 1 ? strategies[0] : undefined);
  const versions = report?.thread?.versions.length ?? 1;
  const noRuns = report?.state === "completed" && (report.runs?.length ?? 0) === 0;
  const completion = report?.state === "completed"
    ? (noRuns ? copy.noMeasuredRuns : summary ? copy.finished : nominated?.metrics ? null : copy.completedReport)
    : report?.state === "running"
      ? copy.underWay
      : copy.didNotFinish;
  const opening = report ? (summary ? report.narrative.verdict ?? completion : completion) : original.error ? copy.detailsUnreadable : reading ? copy.reading : null;
  return (
    <Chip elementRef={elementRef} onFocus={onFocus}
      type={versions > 1 ? copy.reportVersion(report?.thread?.position ?? 1, versions) : types.study}
      icon="flask"
      title={shownTitle}
      badge={report?.setup?.data.simulated ? <Simulated /> : null}
      facts={[
        opening,
        nominated?.metrics ? copy.netReturn(percent(nominated.metrics.net_return)) : null,
        nominated?.metrics ? copy.sharpe(number(nominated.metrics.sharpe, 2)) : null,
        report?.acceptance ? copy.holdout(percent(report.acceptance.metrics.net_return)) : report?.state === "completed" && nominated ? copy.holdoutNotEvaluated : null,
      ]}
      destination={{ page: "study", params: { id: report?.study_id ?? studyId } }}
    />
  );
}

/** Compact single-row banner for pure auto-generated Research Artifacts (§148): shows hard metrics and a single CTA
 *  to open the full Research Report without repeating the page's h1 title or the verdict paragraph below. */
export function ResearchReportBanner({ studyId }: { studyId: string }) {
  const original = useLoad<ReportSummary | undefined>(get<ReportSummary>(`/api/studies/${studyId}/report`), [studyId]);
  const newest = original.value?.kind === "learning" ? undefined : original.value?.thread?.versions.slice(original.value.thread.position).filter((version) => version.state === "completed").at(-1)?.study_id;
  const latest = useLoad<ReportSummary | undefined>(newest && newest !== studyId ? get<ReportSummary>(`/api/studies/${newest}/report`) : async () => undefined, [newest]);
  const report = latest.value ?? original.value;
  const strategies = report?.runs?.filter((run) => run.purpose !== "factor" && run.metrics) ?? [];
  const nominated = strategies.find((run) => run.nominated) ?? (strategies.length === 1 ? strategies[0] : undefined);
  const versions = report?.thread?.versions.length ?? 1;
  const noRuns = report?.state === "completed" && (report.runs?.length ?? 0) === 0;
  const facts = [
    nominated?.metrics ? copy.netReturn(percent(nominated.metrics.net_return)) : null,
    nominated?.metrics ? copy.sharpe(number(nominated.metrics.sharpe, 2)) : null,
    report?.acceptance ? copy.holdout(percent(report.acceptance.metrics.net_return)) : report?.state === "completed" && nominated ? copy.holdoutNotEvaluated : null,
    !nominated?.metrics && report
      ? (report.state === "completed" ? (noRuns ? copy.noMeasuredRuns : copy.fullDiagnostics) : report.state === "running" ? copy.underWay : copy.didNotFinishInspect)
      : !report && original.loading ? copy.readingFigures : null,
  ].filter((item): item is string => Boolean(item));
  return (
    <section className="artifact-lead compact" aria-label={copy.fullReportLabel}>
      <div className="artifact-lead-summary">
        <span className="artifact-lead-eyebrow">
          <Icon name="flask" size={13} />
          <span>{versions > 1 ? copy.fullReportVersion(report?.thread?.position ?? 1, versions) : copy.fullReport}</span>
          {report?.setup?.data.simulated ? <Simulated /> : null}
        </span>
        {facts.length ? (
          <span className="artifact-lead-facts">
            {facts.map((fact, index) => <span key={index}>{fact}</span>)}
          </span>
        ) : null}
      </div>
      <a className="button" {...pageLink({ page: "study", params: { id: report?.study_id ?? studyId } })}>
        {copy.readFullReport} <Icon name="open" size={13} />
      </a>
    </section>
  );
}

type Ranking = { artifact_id?: string; ranking?: { study_id: string; candidate: string; metrics?: Record<string, number | null> }[]; trials?: number; diagnostics?: { pbo?: number | { pbo?: number } | null; dsr?: { probability?: number | null } | null } };

/** A ranking: its first three rows, the experiments counted as trials and the selection-bias estimates; it opens on
 * the output that carries it, and before that output is kept it unfolds its whole table here. */
export function RankingChip({ value, output, children }: { value: Ranking; output?: string; children?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const ranking = value.ranking ?? [];
  if (!ranking.length) return null;
  const pbo = typeof value.diagnostics?.pbo === "number" ? value.diagnostics.pbo : value.diagnostics?.pbo?.pbo;
  const dsr = value.diagnostics?.dsr?.probability;
  return (
    <>
      <Chip
        type={types.ranking}
        icon="chart"
        title={copy.rankedStrategies(ranking.length)}
        facts={[
          ranking.slice(0, 3).map((row, index) => `${index + 1}. ${row.candidate} ${percent(row.metrics?.net_return)}`).join(" · "),
          value.trials != null ? copy.trials(value.trials) : null,
          pbo != null ? copy.overfitting(probability(pbo)) : null,
          dsr != null ? copy.deflatedSharpe(probability(dsr)) : null,
        ]}
        {...(output ? { destination: { page: "artifact" as const, params: { id: output } }, label: copy.openRankingOutput } : children ? { open: () => setOpen(!open), label: open ? copy.hideRanking : copy.showRanking } : {})}
      />
      {open && children ? <div className="record-chip-detail">{children}</div> : null}
    </>
  );
}

/** Clean human-readable folder hint for a file path — strips raw SHA-256 hashes & internal storage directories. */
function readableFolderHint(path: string): string | null {
  const parts = path.split("/").slice(0, -1).filter((seg) => {
    if (!seg || seg.startsWith(".")) return false;
    if (/^[0-9a-f]{24,}$/i.test(seg)) return false;
    if (/^(?:conversations|outputs|publications|units|artifacts|files)$/i.test(seg)) return false;
    if (/^\d+$/.test(seg)) return false;
    return true;
  });
  return parts.length ? parts.slice(-2).join("/") : null;
}

/** A file an agent wrote: opened beside the conversation when it can be, else at its note page. */
export function FileChip({ path, title, onOpen }: { path: string; title?: string; onOpen?(path: string): void }) {
  const name = title ?? path.split("/").at(-1)!;
  return <Chip type={types.document} icon="file" title={name} facts={[readableFolderHint(path)]} {...(onOpen ? { open: () => onOpen(path) } : { destination: { page: "note" as const, params: { path } } })} label={onOpen ? copy.readBeside : copy.openDocument} />;
}

/** A dataset: its name, coverage and whether it is market or simulated data. */
export function DatasetChip({ id }: { id: string }) {
  const described = useLoad(call<any>("data.describe", { dataset: id }), [id]);
  const value = described.value;
  return (
    <Chip
      type={types.dataset}
      icon="database"
      title={value ? datasetName(value.source, value.end) : types.dataset}
      badge={value?.source?.kind === "simulated" ? <Simulated /> : null}
      facts={value ? [copy.stocks(Array.isArray(value.instruments) ? value.instruments.length : value.instruments), copy.dateRange(String(value.start).slice(0, 10), String(value.end).slice(0, 10))] : [described.error ? copy.detailsUnreadable : copy.reading]}
      destination={{ page: "dataset", params: { id } }}
    />
  );
}

/** A custom factor the platform checked: its name, how it was checked and what it covers, opening its dataset. */
export function FactorChip({ field, dataset, value }: { field: string; dataset: string; value?: Record<string, any> }) {
  // A method checked since the factor library (§47) opens its factor page; one from before opens its data.
  const factor = typeof value?.factor === "string" ? value.factor : undefined;
  return (
    <Chip
      type={types.factor}
      icon="factor"
      title={field}
      facts={value ? [value.checks?.causal_execution ? copy.repeatable(value.checks.causal_execution.dates) : copy.earlierCheck, value.coverage ? copy.coverage(value.coverage.instruments, value.coverage.dates) : null, copy.notEvaluated] : []}
      destination={factor ? { page: "factor", params: { id: factor } } : { page: "dataset", params: { id: dataset } }}
    />
  );
}

const STANDING: Record<string, string> = { preparing: copy.standing.preparing, waiting: copy.standing.waiting, not_offered: copy.standing.notOffered };

/** A strategy as it stands now: being prepared, waiting for the user's decision, or in use with how it has done since. */
export function StrategyChip({ id, name, proposal }: { id: string; name?: string; proposal?: string }) {
  const drafts = useLoad(get<{ proposals: { id: string; standing: string; asset_id?: string }[] }>("/api/proposals?state=draft", 10_000), []);
  const followed = useLoad(get<{ strategies: { strategy: string; name?: string; record?: { parts: { out_of_sample: { net_return: number | null; excess_return: number | null; trading_days: number } | null } } | null }[] }>("/api/strategies/tracking", 10_000), []);
  const draft = drafts.value?.proposals.find((item) => (proposal ? item.id === proposal : item.asset_id === id));
  const adopted = followed.value?.strategies.find((item) => item.strategy === id);
  const since = adopted?.record?.parts.out_of_sample;
  const standing = !drafts.value || !followed.value ? copy.readingStanding : adopted ? (since ? copy.inUseSince(signed(since.net_return), signed(since.excess_return), since.trading_days) : copy.inUse) : draft ? (STANDING[draft.standing] ?? copy.onStrategies) : copy.onItsPage;
  const dest = adopted
    ? { target: { page: "strategy" as const, params: { id } } }
    : draft
      ? savedStrategyTarget("", { proposal_id: draft.id, strategy: id, state: draft.standing })
      : { target: { page: "strategy" as const, params: { id } } };
  return <Chip type={types.strategy} icon="layers" title={name ?? adopted?.name ?? types.strategy} facts={[standing]} destination={dest.target} />;
}

/** A source from the Library: its title and length. */
export function SourceChip({ id }: { id: string }) {
  const outline = useLoad(call<any>("resource.outline", { resource_id: id, limit: 1 }), [id]);
  const value = outline.value;
  const resource = value?.resource, web = resource?.metadata?.source_kind === "web";
  return <Chip type={web ? types.savedWebPage : types.source} icon={web ? "link" : "book"} title={resource?.title ?? types.document} facts={[web ? sourceAddress(resource.metadata)?.hostname : null, resource?.outline?.pages ? copy.pages(resource.outline.pages) : null]} destination={{ page: "resource", params: { id, ...(resource?.revision ? { revision: resource.revision } : {}) } }} />;
}

/** What an output carries, as its chip: the engine's description, with a report or strategy read for its facts. */
export function AttachmentChip({ item, output, onOpenFile, compact = false }: { item: Attachment; output?: string; onOpenFile?(path: string): void; compact?: boolean }) {
  if (item.missing) return <Chip type={TYPE[item.kind] ?? item.kind} icon="alert" title={item.title} facts={[copy.noLongerHeld]} />;
  switch (item.kind) {
    case "study":
      return <ReportChip studyId={item.id} title={item.title} summary={!compact} />;
    case "comparison":
      return <Chip type={types.ranking} icon="chart" title={item.title} badge={item.simulated ? <Simulated /> : null} facts={[item.line]} {...(output ? { destination: { page: "artifact" as const, params: { id: output } } } : {})} />;
    case "file":
      return <FileChip path={item.id} title={item.title} {...(onOpenFile ? { onOpen: onOpenFile } : {})} />;
    case "dataset":
      return <Chip type={types.dataset} icon="database" title={item.title} badge={item.simulated ? <Simulated /> : null} facts={[item.line]} destination={{ page: "dataset", params: { id: item.id } }} />;
    case "factor":
      return <Chip type={types.factor} icon="factor" title={item.title.replace(/^Factor /, "")} badge={item.simulated ? <Simulated /> : null} facts={[item.line]} destination={item.id.startsWith("factor-") ? { page: "factor", params: { id: item.id } } : { page: "dataset", params: { id: item.id } }} />;
    case "strategy":
      return <StrategyChip id={item.id} name={item.title} />;
    default:
      return <Chip type={item.kind} icon="file" title={item.title} facts={[item.line]} />;
  }
}

export const TYPE: Record<string, string> = { study: types.study, comparison: types.ranking, file: types.document, dataset: types.dataset, factor: types.factor, strategy: types.strategy };

/** Chips in a row, wrapping. */
export function ChipRow({ children }: { children: ReactNode }) {
  return <div className="chip-row">{children}</div>;
}
