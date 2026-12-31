// One strategy's home (product design §15.6, platform design §31). The header says what it is: its version in use, the
// research lines it was worked on in, its report and its data. Overview shows the periods its figures cover on one time
// axis, the version in use in research, held out and since, and any next version waiting for the user beside the
// version in use, on the test it was never chosen on and where it was chosen. Every figure is measured under the
// strategy's rules, shown and changed there. Portfolio reads its record as a basket: what it held over time, each rebalance, and each stock's contribution, a stock opening its own chart. Improvement is its automatic research. History draws its versions, candidates and every
// study on it. Evaluation only; nothing is traded.

import { FactorsOfStrategy } from "../pages/Factors.tsx";
import { useEffect, useRef } from "react";
import { useProposalAnchor } from "../ui/useProposalAnchor.ts";
import { ApiError, call, capability, get, request } from "../api.ts";
import { Candidate, type Comparison, notesOf, type Proposal } from "../assets/Assets.tsx";
import { type Lineage, LineageView } from "../assets/Lineage.tsx";
import { UsedIn, useProjectNames } from "../ui/projects.tsx";
import { navigate, pageLink } from "../router.ts";
import { Chart, preloadChartRuntime } from "../ui/Chart.tsx";
import { appearance, useAppearance } from "../ui/appearance.ts";
import { Icon } from "../ui/icons.tsx";
import { Card, Empty, ErrorNote, Page, PageNav, Spinner, useLoad, when } from "../ui/kit.tsx";
import { lookedBy } from "../ui/names.ts";
import { datasetName } from "../ui/sharedText.ts";
import { useViewState } from "../ui/viewState.ts";
import { PortfolioView } from "./Portfolio.tsx";
import { ImprovementPanel, standing } from "./Improvement.tsx";
import { signed } from "../ui/numbers.ts";
import { type FigureRow, FiguresTable, type Figures, type Lane, recordChart, type RecordPoint, span, Timeline } from "./Period.tsx";
import { day } from "../ui/dates.ts";
import { RulesPanel } from "./Rules.tsx";
import { describeBetterMeans } from "./rulesForm.ts";
import { nextVersions } from "./proposals.ts";
import { NEEDS } from "../ui/states.ts";
import { askAbout } from "../ui/askAbout.ts";
import { SkeletonChart } from "../ui/Skeleton.tsx";
import { stretchPassage } from "./stretchReading.ts";
import { common } from "../i18n/common.ts";
import { promptDialog } from "../ui/ConfirmDialog.tsx";
import { strategies as copy } from "../i18n/strategies.ts";
import { wave3 } from "../i18n/wave3.ts";

const words = copy.strategy, shared = copy.shared;

/** One stretch of a strategy's record. */
export type RecordPart = Figures & { start: string; end: string; total_execution_cost: number | null };
/** An adopted strategy's record (platform design §42): one simulated account of its version in use over all the data,
 * split at the version's evidence cutoff, the last data date its choice or adoption looked at. */
export type Tracking = {
  strategy: string;
  name: string;
  unavailable?: string;
  study?: string;
  simulated?: boolean;
  data?: { studied: string; studied_end: string; studied_instruments: number; newest: string; newest_end: string; newest_instruments: number };
  /** The strategy's rules the record is measured under; `measured_again` when they differ from its research's. */
  rules?: { digest: string; described: string; measured_again: boolean; objective?: "excess_return" | "net_return" | "sharpe" };
  cutoff?: { date: string; from: { kind: "search" | "holdout" | "comparison"; date: string }[] };
  out_of_sample_days?: number;
  record?: {
    /** The run the record was measured in, whose receipt the holdings read (§186). */
    run?: string;
    window: [string, string];
    engine: string | null;
    at: number;
    parts: { in_sample: RecordPart | null; out_of_sample: RecordPart | null; whole: RecordPart | null };
    decay: { status: "measured"; days: number; observed: number; range: [number, number]; position: "below" | "within" | "above"; recommended_action?: string; cusum?: { triggered?: boolean; statistic?: number } } | { status: "too_few_days"; days: number; needed: number } | { status: "too_little_history"; days: number; in_sample_days: number };
    internal_reconciliation?: { passed?: boolean; numeric_checks_passed?: boolean; exception_count?: number; max_abs_diff?: number; max_cash_residual?: number; ledger_reconciliation?: { max_cash_residual?: number } };
    delisting_settlements?: readonly Record<string, unknown>[] | { count?: number; events?: unknown[] };
    series: RecordPoint[];
  } | null;
  stale?: boolean;
  /** Why the record could not be measured, once the background attempts ran out. */
  failed?: string;
  /** The research lines the measuring study belongs to. */
  projects?: string[];
};
type View = "overview" | "portfolio" | "improvement" | "history";

const VIEWS: { value: View; label: string }[] = [
  { value: "overview", label: words.views.overview },
  { value: "portfolio", label: words.views.portfolio },
  { value: "improvement", label: words.views.improvement },
  { value: "history", label: words.views.history },
];
const RETIRE = words.retire;

/** A strategy's next versions that wait on its page, beside the figures they would replace. */
function delistCountOf(value: readonly Record<string, unknown>[] | { count?: number; events?: unknown[] } | null | undefined): number {
  if (!value) return 0;
  if (Array.isArray(value)) return value.length;
  const obj = value as { count?: number; events?: unknown[] };
  if (typeof obj.count === "number" && Number.isFinite(obj.count)) return obj.count;
  if (Array.isArray(obj.events)) return obj.events.length;
  return 0;
}

/** A strategy not adopted yet: its first version waiting for the user. */
const firstVersions = (proposals: readonly Proposal[], id: string) => proposals.filter((item) => item.asset_id === id && !item.parent);

export function StrategyPage({ id, view = "overview" }: { id: string; view?: string }) {
  useAppearance();
  useEffect(() => { preloadChartRuntime(); }, []);
  const proposalContainer = useRef<HTMLDivElement>(null);
  const lineage = useLoad(get<Lineage>(`/api/assets/${id}/lineage`), [id, view]);
  const tracking = useLoad(get<{ strategies: Tracking[] }>("/api/strategies/tracking"), []);
  const proposals = useLoad(get<{ proposals: Proposal[] }>("/api/proposals?state=draft"), []);
  const loops = useLoad(get<{ loops: { strategy: string; campaign: { state: string; open_round: { index: number | null; number: number } | null } | null }[] }>("/api/improvement"), [id, view]);
  const names = useProjectNames();
  const [page, setPage] = useViewState<{ error?: unknown }>(`strategy:${id}:page`, () => ({}));
  const error = page.error;
  const setError = (error: unknown) => setPage({ error });
  const current: View = VIEWS.some((item) => item.value === view) ? (view as View) : "overview";
  const item = tracking.value?.strategies.find((entry) => entry.strategy === id);
  const value = lineage.value;
  const linkedId = useProposalAnchor(proposalContainer, current === "overview" && value ? proposals.value : undefined);
  const changed = () => {
    lineage.reload();
    tracking.reload();
    proposals.reload();
    loops.reload();
  };
  if (lineage.error && !value) {
    return (
      <Page title={common.pages.strategy}>
        {lineage.error instanceof ApiError && lineage.error.code === "asset_missing" ? (
          <Empty title={words.missingTitle}>{words.missing}</Empty>
        ) : (
          <ErrorNote error={lineage.error} />
        )}
        <button className="button secondary small" onClick={lineage.reload}>{words.retryHistory}</button>
      </Page>
    );
  }
  if (!value) {
    return (
      <Page title={common.pages.strategy}>
        <SkeletonChart label={words.reading} />
      </Page>
    );
  }
  const order = [...value.versions].sort((a, b) => a.created - b.created);
  const active = value.versions.find((version) => version.active);
  // Every research line it was worked in: the studies on it say where they were.
  const projects = [...new Set(value.sources.flatMap((source) => source.projects ?? []))];
  const waiting = nextVersions(proposals.value?.proposals ?? [], id);
  const adopted = value.versions.length > 0;
  const improving = standing(loops.value?.loops.find((loop) => loop.strategy === id));
  return (
    <Page
      title={value.name}
      documentTitle={current === "overview" ? value.name : `${VIEWS.find((option) => option.value === current)!.label} · ${value.name}`}
      subtitle={
        <span className="row wrap" style={{ gap: 8 }}>
          <a className="link-button" {...pageLink({ page: "strategies", params: {} })}>
            {common.pages.strategies}
          </a>
          <span className="faint">· {active ? `${shared.versionNumberInUse(order.indexOf(active) + 1)}${shared.adopted(when(active.created, true))}` : adopted ? words.retired : words.notAdopted}</span>
          <UsedIn projects={projects} names={names} />
          {item?.simulated ? <span className="badge warn">{shared.simulated}</span> : null}
        </span>
      }
      actions={
        <>
          {/* Neither until it is known whether automatic research is under way, so the wrong one is never there to click. */}
          {active && loops.value ? (
            improving ? (
              <a className="button quiet small" {...pageLink({ page: "strategy", params: { id, view: "improvement" } })} title={words.underWay}>
                <span className="dot live" /> {improving}
              </a>
            ) : (
              <a className="button small" {...pageLink({ page: "strategy", params: { id, view: "improvement" } })} title={words.improveTitle}>
                <Icon name="spark" size={14} /> {words.improve}
              </a>
            )
          ) : null}
          {item?.study ? (
            <a className="button quiet small" {...pageLink({ page: "study", params: { id: item.study! } })} title={words.reportTitle}>
              {common.pages.study}
            </a>
          ) : null}
          {item?.data ? (
            <a className="button quiet small" {...pageLink({ page: "dataset", params: { id: item.data!.newest } })} title={words.dataTitle}>
              {common.pages.data}
            </a>
          ) : null}
        </>
      }
    >
      <ErrorNote error={error} />
      {[{ label: words.reads.record, retry: words.retry.record, loaded: tracking }, { label: words.reads.proposals, retry: words.retry.proposals, loaded: proposals }, { label: words.reads.research, retry: words.retry.research, loaded: loops }].map(({ label, retry, loaded }) => loaded.error ? <div key={label} className="note strategy-read-note">
        <span>{loaded.value ? words.notRefreshed(label) : words.notRead(label)}</span>
        <ErrorNote error={loaded.error} />
        <button className="button secondary small" disabled={loaded.loading} onClick={loaded.reload}>{loaded.loading ? common.actions.retrying : retry}</button>
      </div> : null)}
      {lineage.error && current !== "history" ? <div className="stack" style={{ gap: 6, marginBottom: 12 }}><ErrorNote error={lineage.error} /><div className="row"><span className="faint">{words.lastHistory}</span><button className="button secondary small" onClick={lineage.reload}>{words.retryHistory}</button></div></div> : null}
      <PageNav
          label={words.sections}
          value={current}
          options={VIEWS.map((option) => ({ ...option, label: option.value === "overview" && waiting.some((proposal) => proposal.standing === "waiting") ? words.overviewWaiting : option.label, target: { page: "strategy", params: { id, ...(option.value === "overview" ? {} : { view: option.value }) } } }))}
      />
      <div ref={proposalContainer}>
      {linkedId && current === "overview" && proposals.value && !proposals.error && !proposals.value.proposals.some((proposal) => proposal.id === linkedId && proposal.asset_id === id) ? <p className="note" role="status">{words.linkedGone}</p> : null}
      {current === "overview" ? (
        adopted ? (
          <>
            <Overview
              strategy={id}
              item={item}
              waiting={waiting}
              loading={!tracking.value && tracking.loading}
              unavailable={!tracking.value && Boolean(tracking.error)}
              onChange={changed}
              onError={setError}
              reload={() => {
                tracking.reload();
                proposals.reload();
              }}
            />
            <FactorsOfStrategy strategy={id} />
          </>
        ) : (
          !proposals.value ? <Card><span className="row faint" role="status">{proposals.loading ? <><Spinner /> {words.readingProposals}</> : words.proposalsUnavailable}</span></Card> : <FirstVersion strategy={id} proposals={firstVersions(proposals.value.proposals, id)} onChange={changed} onError={setError} />
        )
      ) : current === "portfolio" ? (
        <PortfolioView strategy={id} item={item} loading={!tracking.value && tracking.loading} />
      ) : current === "improvement" ? (
        <Card>
          <ImprovementPanel strategy={id} onChange={changed} onError={setError} />
        </Card>
      ) : (
        <Card>
          <LineageView id={id} retireNote={RETIRE} onChange={changed} />
        </Card>
      )}
      </div>
    </Page>
  );
}

/** A strategy saved from a report and not adopted yet: its first version, for the user to decide on. */
function FirstVersion({ strategy, proposals, onChange, onError }: { strategy: string; proposals: Proposal[]; onChange(): void; onError(error: unknown): void }) {
  // A decision under way survives leaving the page and coming back.
  const [view, setView] = useViewState<{ busy?: string }>(`strategy:${strategy}:first-version`, () => ({}));
  const busy = view.busy;
  const setBusy = (busy?: string) => setView({ busy });
  const decide = async (proposal: Proposal, approve: boolean, reason?: string) => {
    setBusy(proposal.id);
    onError(undefined);
    try {
      await request("POST", `/api/proposals/${proposal.id}/decide`, { approve, ...(reason ? { reason } : {}) });
      onChange();
    } catch (failure) {
      onError(failure);
    } finally {
      setBusy(undefined);
    }
  };
  const shown = proposals.filter((proposal) => proposal.standing !== "replaced");
  if (!shown.length) return <Card><div className="faint">{words.nothingWaiting}</div></Card>;
  return (
    <div className="stack" style={{ gap: 16 }}>
      {shown.map((proposal) => (
        <Card key={proposal.id}>
          {proposal.standing === "preparing" ? (
            <div className="faint">{words.checking}</div>
          ) : (
            <Candidate item={proposal} title={NEEDS.decision} {...(proposal.standing === "not_offered" ? { notes: notesOf(proposal) } : {})} busy={busy === proposal.id} onDecide={(approve, reason) => void decide(proposal, approve, reason)} />
          )}
        </Card>
      ))}
    </div>
  );
}

/** The version in use on one time axis with its figures, and next versions waiting for the user's decision. */
function Overview({ strategy, item, waiting, loading, unavailable, onChange, onError, reload }: { strategy: string; item?: Tracking; waiting: Proposal[]; loading: boolean; unavailable: boolean; onChange(): void; onError(error: unknown): void; reload(): void }) {
  const overview = useLoad(call<{ datasets: { id: string; source: Record<string, any> }[]; resources?: { id: string; title: string }[] }>("workspace.overview"), []);
  const [view, setView] = useViewState<{ busy?: string }>(`strategy:${strategy}:overview`, () => ({}));
  const busy = view.busy;
  const setBusy = (busy?: string) => setView({ busy });
  const measuring = Boolean(item?.stale && !item.failed) || waiting.some((proposal) => proposal.comparison && !proposal.comparison.current && !proposal.comparison.failed);
  // Newer days, and next versions compared under the rules in force, are measured in the background; look again until they are.
  useEffect(() => {
    if (!measuring) return;
    const timer = setInterval(() => { if (document.visibilityState === "visible") reload(); }, 4000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [measuring]);
  const act = async (key: string, run: () => Promise<unknown>) => {
    setBusy(key);
    onError(undefined);
    try {
      await run();
      onChange();
    } catch (failure) {
      onError(failure);
    } finally {
      setBusy(undefined);
    }
  };
  const data = item?.data;
  const names = new Map((overview.value?.datasets ?? []).map((entry) => [entry.id, datasetName(entry.source as never)]));
  const compared = waiting.filter((proposal) => (proposal.standing === "waiting" || proposal.standing === "not_offered") && proposal.comparison?.current);
  const separately = async (proposal: Proposal) => {
    const name = await promptDialog(words.separatePrompt, (proposal.asset.content as { name?: string }).name ?? words.separateName(proposal.asset.name));
    if (name === null) return;
    void act(proposal.id, async () => {
      const kept = await request<{ asset_id: string }>("POST", `/api/proposals/${proposal.id}/separate`, { name });
      navigate({ page: "strategy", params: { id: kept.asset_id } });
    });
  };
  return (
    <div className="stack" style={{ gap: 16 }}>
      {loading ? <Card><SkeletonChart label={words.readingRecord} /></Card>
        : unavailable ? <Card><Empty title={words.recordUnavailableTitle}>{words.recordUnavailable}</Empty></Card>
        : !item || item.unavailable || !item.cutoff ? <Card><div className="faint">{item?.unavailable ?? words.notFollowed}</div></Card>
        : <Card>
        <div className="strategy-body" style={{ marginTop: 0, paddingTop: 0, borderTop: 0 }}>
          {waiting.map((proposal) => <div key={proposal.id} className="notice-bar">
            <span>{proposal.comparison?.current === false ? words.notices.notComparable : proposal.comparison?.verdict ? (proposal.comparison.verdict.better ? words.notices.better : words.notices.notBetter) : words.notices.waiting}</span>
            <button className="button quiet small" onClick={() => document.getElementById(`comparison-${proposal.id}`)?.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" })}>{words.reviewComparison}</button>
          </div>)}
          {item.record ? (<>
            <Chart option={recordChart(item.record.series, marksOf(item), item.cutoff?.date, item.out_of_sample_days)} height={460} label={words.chartLabel} askStretch={(from, to) => askAbout(stretchPassage(item.record!.series, from, to, item.name, strategy))} />
            <p className="chart-reading faint">{appearance().updown === "red-up" ? words.chartReading(words.colours.red, words.colours.green) : words.chartReading(words.colours.green, words.colours.red)}</p>
          </>) : null}
          <FiguresTable caption={compared.length ? shared.versionInUse : undefined} rows={rowsOf(item)} />
          {item.record ? <Decay decay={item.record.decay} /> : null}
          {item.record?.internal_reconciliation ? (() => {
            const recon = item.record.internal_reconciliation;
            const reconFailed = recon.numeric_checks_passed === false || recon.passed === false || (recon.exception_count ?? 0) > 0;
            const maxDiff = recon.ledger_reconciliation?.max_cash_residual ?? recon.max_cash_residual ?? recon.max_abs_diff;
            return (
              <div className={`verdict-line ${reconFailed ? "warn" : "plain"}`}>
                <span className="dot" />
                <span>
                  {reconFailed
                    ? wave3.strategy.trackingReconMismatch(typeof maxDiff === "number" ? wave3.report.maxDiff(maxDiff.toExponential(2)) : "")
                    : wave3.strategy.trackingReconVerified(typeof maxDiff === "number" ? wave3.report.maxDiff(maxDiff.toExponential(2)) : "")}
                </span>
              </div>
            );
          })() : null}
          {(() => {
            const delistCnt = delistCountOf(item.record?.delisting_settlements);
            return delistCnt > 0 ? (
              <div className="note warn" role="note" data-tracking-delistings="true">
                {wave3.strategy.trackingDelistings(delistCnt)}
              </div>
            ) : null;
          })()}
          {compared.length ? <Timeline lanes={lanesOf(compared)} /> : null}
          <SubledgerAndFilingTools strategy={item.strategy} study={item.study} run={item.record?.run} resources={overview.value?.resources ?? []} onError={onError} />
        </div>
        <div className="strategy-foot">
          <span>
            {[
              data
                ? `${words.dataFoot(names.get(data.studied) ?? common.pages.data, data.studied_instruments, day(data.studied_end))}${data.newest !== data.studied ? words.dataNow(data.newest_instruments, day(data.newest_end)) : ""}`
                : "",
              item.rules?.measured_again ? words.measuredAgain : "",
              item.record ? words.backtested : "",
              item.record ? words.updated(when(item.record.at, true)) : "",
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
          {!item.simulated && data && !item.stale ? (
            <button className="button secondary small" disabled={busy === "refresh"} onClick={() => void act("refresh", () => capability("data.refresh", { dataset: data.newest }))}>
              {busy === "refresh" ? words.refreshing : words.refresh}
            </button>
          ) : null}
          {item.stale ? (
            <button className="button secondary small" disabled={busy === "track"} onClick={() => void act("track", () => request("POST", `/api/strategies/${item.strategy}/track`))}>
              {busy === "track" ? words.measuring : item.failed ? shared.tryAgain : words.measureNow}
            </button>
          ) : null}
        </div>
        <RulesPanel strategy={item.strategy} onChange={onChange} />
      </Card>}
      {waiting.map((proposal) =>
        proposal.standing === "preparing" ? (
          <Card key={proposal.id}>
            <div className="faint">{words.newChecking}</div>
          </Card>
        ) : proposal.standing === "waiting" || proposal.standing === "not_offered" ? (
          <Card key={proposal.id}>
            <span id={`comparison-${proposal.id}`} />
            <Candidate
              item={proposal}
              title={words.decide}
              plain
              {...(proposal.standing === "not_offered" ? { notes: notesOf(proposal) } : {})}
              busy={busy === proposal.id}
              onDecide={(approve, reason) => void act(proposal.id, () => request("POST", `/api/proposals/${proposal.id}/decide`, { approve, ...(reason ? { reason } : {}) }))}
              alternative={{ label: words.separate, onClick: () => separately(proposal) }}
              lead={proposal.comparison?.current && proposal.comparison.verdict ? <Verdict verdict={proposal.comparison.verdict} /> : undefined}
              foldScope
              adoptLeads={proposal.comparison?.verdict?.better !== false}
            >
              <Found proposal={proposal} />
              <Compared compared={proposal.comparison ?? { current: false, missing: true }} basis={item?.study} busy={busy === `compare:${proposal.id}`} onRetry={() => void act(`compare:${proposal.id}`, () => request("POST", `/api/proposals/${proposal.id}/compare`))} />
            </Candidate>
          </Card>
        ) : null,
      )}
    </div>
  );
}

/** Where each waiting next version was chosen and the test both versions ran on, on one axis. */
function lanesOf(waiting: Proposal[]): Lane[] {
  return waiting.flatMap((proposal, index) => {
    const group = waiting.length > 1 ? words.newVersionN(index + 1) : shared.newVersion;
    return [
      { group, label: words.chosenOn, window: proposal.comparison!.search!.window, kind: "searched" as const },
      { group, label: words.testBoth, window: proposal.comparison!.test!.window, kind: "evaluation" as const },
    ];
  });
}

const CUTOFF: Record<string, string> = words.cutoff;

/** The record's marks: where the version's selection stopped seeing data, and where the data stood when it was
 * adopted, when that is later. */
function marksOf(item: Tracking) {
  const marks = [{ date: item.cutoff!.date, label: words.chosenUpTo }];
  if (item.data && item.data.studied_end.slice(0, 10) > item.cutoff!.date.slice(0, 10) && item.data.studied_end.slice(0, 10) < item.data.newest_end.slice(0, 10)) marks.push({ date: item.data.studied_end, label: words.dataAtAdoption });
  return marks;
}

/** The record's figures: in-sample (the days its choice or adoption looked at), out-of-sample (the days after) and the
 * whole, with what stands in for figures not there yet. */
function rowsOf(item: Tracking): FigureRow[] {
  const parts = item.record?.parts;
  const set = item.cutoff!.from.reduce((latest, entry) => (entry.date >= latest.date ? entry : latest));
  const pending = item.failed ? words.couldNotMeasure(item.failed) : item.record ? words.needsUpdating : `${item.data?.newest_end ? shared.measurementThrough(day(item.data.newest_end)) : shared.measurementNeeded}${words.useMeasureNow}`;
  if (!parts) return [{ label: words.record, note: pending }];
  const row = (label: string, part: RecordPart | null, note: string): FigureRow => (part ? { label, window: [part.start, part.end], figures: part } : { label, note });
  return [
    row(words.inSampleThrough(CUTOFF[set.kind] ?? words.itsChoice), parts.in_sample, words.noDaysBefore),
    row(shared.outOfSample, parts.out_of_sample, item.simulated ? words.simulatedNoDays : words.noDaysAfter(day(item.cutoff!.date))),
    row(words.whole, parts.whole, ""),
  ];
}

const POSITION = words.position;

/** The decay check in one line: silent until there are enough out-of-sample days, then where the out-of-sample stretch
 * falls against what the in-sample one implies, a warning when it falls below. */
function Decay({ decay }: { decay: NonNullable<Tracking["record"]>["decay"] }) {
  if (decay.status === "too_few_days") return <div className="faint">{words.decayWaits(decay.needed, decay.days)}</div>;
  if (decay.status === "too_little_history") return <div className="faint">{words.decayTooLittle(decay.in_sample_days)}</div>;
  return (
    <div className={`verdict-line ${decay.position === "below" || decay.cusum?.triggered ? "warn" : "plain"}`}>
      <span className="dot" />
      <span>
        {words.decay(POSITION[decay.position], signed(decay.observed), decay.days, signed(decay.range[0]), signed(decay.range[1]))}
        {decay.cusum?.triggered ? wave3.strategy.cusumAlarm : ""}
      </span>
    </div>
  );
}

/** Interactive Subledger reconciliation & Filing Alpha extraction triggers (GAP-Q-05 / W3-Q-P0-06). */
function SubledgerAndFilingTools({
  strategy,
  study,
  run,
  resources,
  onError,
}: {
  strategy: string;
  study?: string;
  run?: string;
  resources: readonly { id: string; title: string }[];
  onError(error: unknown): void;
}) {
  const [ledgerKind, setLedgerKind] = useViewState<"index_enhanced" | "borrowable_long_short" | "index_futures_overlay">(`strategy:${strategy}:subledger-kind`, () => "index_enhanced");
  const [resourceId, setResourceId] = useViewState<string>(`strategy:${strategy}:filing-resource`, () => "");
  const [instrument, setInstrument] = useViewState<string>(`strategy:${strategy}:filing-instrument`, () => "SH600519");
  const [fiscalPeriod, setFiscalPeriod] = useViewState<string>(`strategy:${strategy}:filing-period`, () => "2024Q1");
  const [busy, setBusy] = useViewState<string | undefined>(`strategy:${strategy}:tool-busy`, () => undefined);
  const [result, setResult] = useViewState<{ kind: "subledger" | "filing"; data: Record<string, unknown> } | undefined>(`strategy:${strategy}:tool-result`, () => undefined);
  const effectiveResource = resourceId || resources[0]?.id || "";

  const runSubledger = async () => {
    if (busy) return;
    setBusy("subledger");
    onError(undefined);
    try {
      const res = await request<Record<string, unknown>>("POST", `/api/strategies/${strategy}/subledger-reconcile`, {
        kind: ledgerKind,
        ...(run ? { run_id: run } : {}),
        ...(study ? { study_id: study } : {}),
      });
      setResult({ kind: "subledger", data: res });
    } catch (failure) {
      onError(failure);
    } finally {
      setBusy(undefined);
    }
  };
  const runFiling = async () => {
    if (busy || !effectiveResource) return;
    setBusy("filing");
    onError(undefined);
    try {
      const today = new Date().toISOString().slice(0, 10);
      const res = await capability<Record<string, unknown>>("filing.extract", {
        resource_id: effectiveResource,
        instrument: instrument.trim() || "SH600519",
        fiscal_period: fiscalPeriod.trim() || "2024Q1",
        report_type: "original",
        revision_id: "v1",
        announced_at: `${today}T00:00:00Z`,
        effective_at: `${today}T00:00:00Z`,
      });
      setResult({ kind: "filing", data: res });
    } catch (failure) {
      onError(failure);
    } finally {
      setBusy(undefined);
    }
  };
  const summaryRows = result
    ? Object.entries(result.data)
        .filter(([k, v]) =>
          ["passed", "kind", "benchmark_weights_basis", "observations", "max_benchmark_weight_sum_err", "max_cash_residual", "max_combined_nav_residual", "source_artifact_id", "instrument", "fiscal_period", "available_at", "effective_at", "pit_eligible", "status"].includes(k) &&
          (typeof v === "string" || typeof v === "number" || typeof v === "boolean"),
        )
        .map(([k, v]) => [
          wave3.strategy.summaryLabels[k] ?? k.replace(/_/g, " "),
          typeof v === "boolean"
            ? (v ? wave3.report.reconStatusVerified : wave3.report.reconStatusMismatch)
            : wave3.strategy.formatSummaryValue(k, String(v)),
        ] as [string, string])
    : [];
  return (
    <details className="more" style={{ marginTop: 10 }} data-quant-tools="true">
      <summary className="faint" style={{ fontSize: "0.78125rem" }}>
        {wave3.strategy.quantToolsSummary}
      </summary>
      <div className="stack" style={{ gap: 8, marginTop: 8 }}>
        <div className="row wrap" style={{ gap: 8, alignItems: "center" }}>
          <select className="input" aria-label={wave3.strategy.subledgerModeLabel} value={ledgerKind} onChange={(e) => setLedgerKind(e.target.value as typeof ledgerKind)}>
            <option value="index_enhanced">{wave3.strategy.subledgerIndexEnhanced}</option>
            <option value="borrowable_long_short">{wave3.strategy.subledgerBorrowable}</option>
            <option value="index_futures_overlay">{wave3.strategy.subledgerFutures}</option>
          </select>
          <button type="button" className="button secondary small" disabled={Boolean(busy)} onClick={() => void runSubledger()}>
            {busy === "subledger" ? <Spinner /> : null} {wave3.strategy.reconcileSubledger}
          </button>
        </div>
        {resources.length > 0 ? (
          <div className="row wrap" style={{ gap: 8, alignItems: "center" }}>
            <select className="input" aria-label={wave3.strategy.filingResourceLabel} value={effectiveResource} onChange={(e) => setResourceId(e.target.value)}>
              {resources.map((res) => (
                <option key={res.id} value={res.id}>{res.title}</option>
              ))}
            </select>
            <input className="input" style={{ width: 130 }} value={instrument} onChange={(e) => setInstrument(e.target.value)} placeholder={wave3.strategy.filingInstrumentPlaceholder} />
            <input className="input" style={{ width: 110 }} value={fiscalPeriod} onChange={(e) => setFiscalPeriod(e.target.value)} placeholder={wave3.strategy.filingPeriodPlaceholder} />
            <button type="button" className="button secondary small" disabled={Boolean(busy) || !effectiveResource} onClick={() => void runFiling()}>
              {busy === "filing" ? <Spinner /> : null} {wave3.strategy.extractFilingAlpha}
            </button>
          </div>
        ) : (
          <div className="faint" style={{ fontSize: "0.75rem" }}>{wave3.strategy.noFilingResources}</div>
        )}
        {result ? (
          <div className="stack" style={{ gap: 6, padding: 10, border: "1px solid var(--line)", borderRadius: 6 }} data-quant-tool-summary="true">
            <div className="row between wrap" style={{ gap: 8 }}>
              <strong style={{ fontSize: "0.78125rem" }}>{wave3.strategy.resultSummaryTitle}</strong>
              {typeof result.data.passed === "boolean" ? (
                <span className={`badge ${result.data.passed ? "good" : "warn"}`}>
                  {result.data.passed ? wave3.report.reconStatusVerified : wave3.report.reconStatusMismatch}
                </span>
              ) : null}
            </div>
            {summaryRows.length ? (
              <dl className="facts compact" style={{ margin: 0 }}>
                {summaryRows.map(([label, val]) => (
                  <div key={label} style={{ display: "contents" }}>
                    <dt>{label}</dt>
                    <dd>{val}</dd>
                  </div>
                ))}
              </dl>
            ) : null}
            <details className="more">
              <summary className="faint" style={{ fontSize: "0.75rem" }}>{wave3.strategy.rawJsonDetails}</summary>
              <pre className="audit-text" style={{ maxHeight: 240, overflow: "auto", margin: "6px 0 0" }}>{JSON.stringify(result.data, null, 2)}</pre>
            </details>
          </div>
        ) : null}
      </div>
    </details>
  );
}

const CHANGES = words.changes;
const RULES: Record<string, (from: any, to: any) => string> = {
  rebalance_every: (from, to) => CHANGES.rebalanceEvery(String(from), String(to)),
  top_k: (from, to) => CHANGES.topK(String(from), String(to)),
  expression: () => CHANGES.expression,
  min_signal: (from, to) => (to == null ? CHANGES.minSignalDropped : `${CHANGES.minSignal(String(to))}${from == null ? "" : CHANGES.minSignalFrom(String(from))}`),
  processing: () => CHANGES.processing,
  transforms: () => CHANGES.transforms,
  extra_features: () => CHANGES.extraFeatures,
  model: (from, to) => CHANGES.model(String(from), String(to)),
  rebalance: () => CHANGES.rebalance,
  portfolio: () => CHANGES.portfolio,
  composition: () => CHANGES.composition,
  regression: () => CHANGES.regression,
  ridge_alpha: () => CHANGES.ridgeAlpha,
  signal_units: () => CHANGES.signalUnits,
};

/** What a next version changes in the rules, in the reader's words. */
function ruleChanges(from: Record<string, unknown> | undefined, to: Record<string, unknown>): string[] {
  if (!from) return [];
  return Object.keys(RULES).filter((key) => JSON.stringify(from[key] ?? null) !== JSON.stringify(to[key] ?? null)).map((key) => RULES[key]!(from[key], to[key]));
}

/** What a next version changes and the work that found it: the user's own study, or automatic research. */
function Found({ proposal }: { proposal: Proposal }) {
  const changes = ruleChanges(proposal.parent?.content as Record<string, unknown> | undefined, proposal.asset.content as Record<string, unknown>);
  return (
    <div className="stack" style={{ gap: 2 }}>
      {changes.length ? <div>{words.changed(changes.join(words.changeSeparator))}</div> : null}
      <div className="faint">
        {proposal.round ? words.foundByResearch : words.foundByStudy}{" "}
        ·{" "}
        <a className="link-button" {...pageLink({ page: "study", params: { id: proposal.source } })}>
          {words.openStudy}
        </a>
      </div>
    </div>
  );
}

/** The rules' verdict on the test, the first thing the user reads about a next version. */
function Verdict({ verdict }: { verdict: NonNullable<Comparison["verdict"]> }) {
  return (
    <div className={`verdict-line ${verdict.better ? "good" : "warn"}`}>
      <span className="dot" />
      <span>
        <strong>{verdict.period === "validation" ? (verdict.better ? words.verdict.betterValidation : words.verdict.notBetterValidation) : verdict.better ? words.verdict.betterComparison : words.verdict.notBetterComparison}</strong>
        {" — "}
        {verdict.better ? words.byRules(describeBetterMeans(verdict.better_means)) : words.byRulesNot(verdict.reasons.map((reason) => reason.charAt(0).toLowerCase() + reason.slice(1)).join(words.reasonSeparator))}
      </span>
    </div>
  );
}

/** A next version beside the version in use, measured alike under the strategy's rules: first on the test it was never
 * chosen on, the evidence, then where it was chosen. A comparison under earlier rules, or from before next versions were
 * measured on a test, is measured again in the background; only a failure asks the user to try again. */
function Compared({ compared, basis, busy, onRetry }: { compared: Comparison; basis?: string; busy: boolean; onRetry(): void }) {
  if (!compared.current || !compared.search || !compared.test) {
    const why = compared.missing
      ? words.whyMissing
      : compared.stale_reasons?.join(" ") || words.whyStale;
    if (compared.failed) {
      return (
        <div className="row between wrap" style={{ gap: 8 }}>
          <div className="faint">
            {why}{words.remeasureFailed(compared.failed)}
          </div>
          <button className="button secondary small" disabled={busy} onClick={onRetry}>
            {shared.tryAgain}
          </button>
        </div>
      );
    }
    return (
      <div className="faint">
        {why}
        {compared.measuring ? words.remeasuring : words.remeasureWaits}
      </div>
    );
  }
  const looks = compared.test.earlier_looks;
  // Its own earlier measurements count: rules or calculations changed after its test was seen.
  const named = { ...(basis ? { [basis]: words.namedRecord } : {}), ...(compared.study ? { [compared.study]: words.namedComparison } : {}) };
  return (
    <>
      <FiguresTable
        caption={`${looks.length ? words.onReused : words.onHeldOut} · ${span(compared.test.window)}`}
        rows={[
          { label: shared.versionInUse, figures: compared.test.in_use as Figures },
          { label: shared.newVersion, figures: compared.test.candidate as Figures },
        ]}
      />
      <FiguresTable
        caption={words.chosenWhere(span(compared.search.window))}
        rows={[
          { label: shared.versionInUse, figures: compared.search.in_use as Figures },
          { label: shared.newVersion, figures: compared.search.candidate as Figures },
        ]}
      />
      <div className="faint">
        {words.measuredLike}
        {looks.length ? words.lookedBefore(lookedBy(looks, named)) : words.notLookedBefore}
        {compared.test.followed?.length ? words.followed : ""}
      </div>
    </>
  );
}
