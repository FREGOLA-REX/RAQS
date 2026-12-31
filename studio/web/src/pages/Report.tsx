// A study as a research report: the answer first, then the setup in plain words, signal diagnostics, the strategy's
// results with its risk, relative, monthly, exposure and trading profile, the out-of-sample check, how much searching
// produced the result, and what limits it. Internal ids, the agent's working brief and evidence handles are kept in the
// audit record, closed by default.

import type { EChartsOption } from "echarts";
import { createContext, type ReactNode, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { call, capability, fetchQuery, get, request } from "../api.ts";
import { pageLink, useNavigator } from "../router.ts";
import { areaFill, base, Chart, Figure, FigurePanel, preloadChartRuntime, roles } from "../ui/Chart.tsx";
import { deepestDrawdown, drawdownNote } from "../ui/drawdown.ts";
import { Card, Details, ErrorNote, headline, Metric, Page, Segmented, Spinner, Status, TableViewport, useConversations, useLoad, when } from "../ui/kit.tsx";
import { number, percent, probability, signed } from "../ui/numbers.ts";
import { Icon } from "../ui/icons.tsx";
import { useAppearance } from "../ui/appearance.ts";
import { ReadAloud } from "../ui/ReadAloud.tsx";
import { ExportMenu, reportDocument } from "../ui/Export.tsx";
import { localizeFactorName, pitOmissionDisclosure, selectSetupQuantRun, type PortfolioMethodSummary, type RiskModelSummary } from "../ui/quantMethods.ts";
import { Term } from "../ui/Term.tsx";
import { TERMS } from "../ui/terms.ts";
import { UsedIn, useProjectNames } from "../ui/projects.tsx";
import { Markdown } from "../chat/Markdown.tsx";
import { ReportAudit, type ReportAuditRecord } from "./ReportAudit.tsx";
import { minutesOf, ReportSetup, type ReportSetupData } from "./ReportSetup.tsx";
import { useViewState } from "../ui/viewState.ts";
import { comparisonReference, holdingPeriod, referenceCurveName, referenceReading } from "../ui/names.ts";
import { AskAbout } from "../ui/AskAbout.tsx";
import { SkeletonReport } from "../ui/Skeleton.tsx";
import { common } from "../i18n/common.ts";
import { localeTag } from "../i18n/locale.ts";
import { confirmDialog } from "../ui/ConfirmDialog.tsx";
import { report as catalog } from "../i18n/report.ts";
import { classifyReportLoadError } from "./reportError.ts";
import { humanFactorTitle } from "../ui/factorTitle.ts";
import { localizeAttributionMethod, localizeConstruction, savedStrategyTarget } from "../ui/reportLocale.ts";
import { isUnpromotedSpotlight } from "../ui/reportSpotlight.ts";
import { wave3 } from "../i18n/wave3.ts";
import { delistingSettlementCount, type DelistingSettlementsPayload } from "../ui/exportDiscipline.ts";
import "./report-document.css";

const copy = catalog.page, joins = catalog.joins;

export type Account = { equity: { date: string; strategy: number; benchmark: number }[]; drawdown: { date: string; drawdown: number }[]; benchmark: string | null; benchmark_return: number | null };
type Metrics = Record<string, number | null>;
type Series = { date: string; value: number | null }[];
type Diagnostics = {
  horizon: number;
  ic: number | null;
  rank_ic: number | null;
  icir: number | null;
  ic_t_statistic: number | null;
  ic_p_value: number | null;
  ic_confidence_lower: number | null;
  ic_confidence_upper: number | null;
  ic_days: number | null;
  label_pairs: number | null;
  horizons: { horizon: number; ic: number | null; rank_ic: number | null; ic_t_statistic: number | null; ic_confidence_lower: number | null; ic_confidence_upper: number | null }[];
  groups: { group: number; mean_forward_return: number | null; positive_fraction: number | null }[];
  ic_series?: { date: string; ic: number | null; rank_ic: number | null }[];
  spread?: { mean: number | null; positive_fraction: number | null; series: Series };
  stability?: { rank_autocorrelation: number | null; top_group_turnover: number | null };
  coverage?: number | null;
};
type Performance = {
  risk: Metrics;
  relative: Record<string, number | string | null>;
  trades: Metrics;
  drawdowns: Metrics;
  months: { period: string; net_return: number; execution_cost: number }[];
  rolling: { window: number; series: { date: string; sharpe: number | null }[] };
  exposure: { date: string; cash: number; positions: number; effective_positions: number; largest_weight: number }[];
  activity: { date: string; turnover: number | null; cost: number | null }[];
  attribution?: Attribution | null;
  regimes?: Regime[];
  regime_window?: number;
  /** `forced`: breaches the strategy could not trade away at that open (no quote or volume, limit-down, a partly filled
   * sale); they do not count against the constraints. Receipts from before carry none. */
  checks?: { reconciliation: boolean; constraints: boolean | null; breaches: number; forced?: number };
};
type PerformanceSettings = { annualization?: number; risk_free_annual?: number; minimum_return_annual?: number; tail_confidence?: number };
/** The strategy in one kind of market, classed by what was known before each session. */
type Regime = { dimension: "trend" | "volatility"; regime: string; sessions: number; net_return: number; benchmark_return: number; beat_benchmark_fraction: number; annual_sharpe: number | null };
/** Re-choosing the best strategy chronologically among the recorded ones, scored on the periods that followed. */
type WalkForward = { status: string; folds?: number; observations?: number; compound_return?: Record<string, number>; score?: Record<string, number | null>; statistic?: string; mean_test_rank_percentile?: number | null; switches?: number };
type Attribution = {
  attribution_model?: string;
  styles: string[];
  omitted_styles?: string[];
  industry_attribution_status?: string;
  exposure: { average: Record<string, number>; series?: ({ date: string } & Record<string, number | string | null>)[] };
  industries: { industry: string; portfolio: number; benchmark: number; active: number }[] | null;
  attribution: Record<string, number>;
  method: string;
};
type ReconciliationRecord = {
  passed?: boolean;
  numeric_checks_passed?: boolean;
  exception_count?: number;
  max_abs_diff?: number;
  max_cash_residual?: number;
  ledger_reconciliation?: { max_cash_residual?: number };
  nav_diff?: number;
  status?: string;
};
export { delistingSettlementCount };
type StressScenario = {
  label?: string;
  multiplier?: number;
  cost_multiplier?: number;
  delay_bars?: number;
  execution_delay_bars?: number;
  net_return?: number | null;
  sharpe?: number | null;
  max_drawdown?: number | null;
  survived?: boolean;
};
type CapacityCurveRow = {
  capital_multiplier?: number;
  initial_cash?: number;
  run_id?: string;
  artifact_id?: string;
  net_return?: number | null;
  sharpe?: number | null;
  max_drawdown?: number | null;
  turnover?: number | null;
  total_execution_cost?: number | null;
  numeric_checks_passed?: boolean | null;
};
type StressResult = {
  scenarios?: StressScenario[];
  capacity_curve?: CapacityCurveRow[];
};
const PART: [string, string][] = Object.entries(copy.parts);
/** What a reviewer asks of one strategy result, from its own days (platform design §36.8). */
type Evidence = { sharpe_interval: [number, number] | null; ahead_of_universe: number | null; net_return_double_costs: number | null; featured_ahead?: number | null; featured_difference?: [number, number] | null; cash_weight?: { mean: number; max: number }; years?: { year: string; start: string; end: string; net_return: number; universe_return: number }[] };
/** How a learned weighting went over a run: its refits, and how many found no feature with a usable IC. */
type Refits = { refits: number; no_direction: number; policy: "equal" | "hold" | "raise" };
/** A candidate as the report shows it: every formula its signal reads, and its construction in the engine's words. */
type Candidate = { name: string; inputs: string[]; describes?: string[]; construction: string; refits?: Refits; definitions?: Record<string, string | null> };
type Run = {
  run_id: string;
  purpose: string;
  status: string;
  nominated: boolean;
  featured?: boolean;
  in_use?: boolean;
  artifact_id?: string;
  candidate?: Candidate;
  metrics?: Metrics;
  account?: Account;
  performance?: Performance | null;
  diagnostics?: Diagnostics;
  evidence?: Evidence;
  factors?: { id: string; name: string }[];
  risk_model_summary?: RiskModelSummary | null;
  portfolio_method_summary?: PortfolioMethodSummary | null;
  internal_reconciliation?: ReconciliationRecord | null;
  delisting_settlements?: DelistingSettlementsPayload;
  stress?: StressResult | null;
};

/** A number of the data's periods in words: trading days for daily data, its bars otherwise. */
export const periodsOf = (frequency?: string) => (count: number) =>
  !frequency || frequency === "daily" ? copy.tradingDays(count) : minutesOf(frequency) ? copy.minuteBars(count, minutesOf(frequency)!) : copy.periodBars(count, frequency);
const Periods = createContext(periodsOf());

/** The constraint check in words: breaches the strategy chose, and holdings it could not sell or trim at a rebalance. */
function constraintsText(checks: NonNullable<Performance["checks"]>): string {
  if (checks.constraints === null) return "—";
  const forced = checks.forced ?? 0;
  const carried = forced ? copy.constraints.carried(forced) : "";
  if (checks.constraints) return forced ? copy.constraints.metWhereAllowed(carried) : copy.constraints.metEvery;
  return `${copy.constraints.breaches(checks.breaches - forced)}${forced ? copy.constraints.alsoCarried(carried) : ""}`;
}


/** Turnover for a tile: a year's, with the period's total in the label, or the period's when its length is unknown. */
const turnoverTile = (metrics: Metrics) => {
  const total = metrics.turnover as number | null | undefined;
  const days = metrics.trading_days as number | null | undefined;
  if (total == null || !Number.isFinite(total)) return { label: copy.turnoverYear, value: "—" };
  return days ? { label: copy.turnoverYearOver(number(total, 1)), value: `${number((total * 252) / days, 1)}×` } : { label: copy.turnoverPeriod, value: `${number(total, 1)}×` };
};

/** A lead's range in the objective's units: a Sharpe difference, or percentage points of compound return. */
const leadText = ([low, high]: [number, number], metric?: string) => (metric === "sharpe" ? joins.range(number(low, 2), number(high, 2)) : copy.leadPoints(number(low * 100, 1), number(high * 100, 1)));

/** The universe's own return beside the relative figures, once when every candidate was measured over the same days. */
function referenceReturnText(runs: Run[], name: string): string {
  const returns = [...new Set(runs.map((run) => run.metrics?.benchmark_return).filter((value): value is number => value != null).map((value) => value.toFixed(4)))];
  return returns.length === 1 ? copy.referenceReturned(name, percent(Number(returns[0]))) : "";
}

/** Prefer actual recorded reference status over a generic definition of a newly configured benchmark. */

/** Each candidate's net return by calendar year beside the universe's: whether a result holds across years or rests on one. */
function Years({ runs }: { runs: Run[] }) {
  const measured = runs.filter((run) => run.evidence?.years?.length);
  const first = measured[0]?.evidence?.years ?? [];
  if (first.length < 2) return null;
  const span = (rows: { start: string; end: string }[]) => rows.map((row) => `${row.start}–${row.end}`).join();
  const sameDays = measured.every((run) => span(run.evidence!.years!) === span(first));
  // Trading years open in the first week of January and close in the last of December.
  const partial = [first[0]!, first.at(-1)!].filter((row) => row.start.slice(5, 10) > "01-07" || row.end.slice(5, 10) < "12-24");
  return (
    <>
      <h3 className="section-title">{copy.years.title}</h3>
      <TableViewport label={copy.years.label}>
      <table className="table numeric">
        <thead>
          <tr>
            <th>{copy.netReturn}</th>
            {first.map((row) => (
              <th key={row.year}>{row.year}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {sameDays ? (
            <tr>
              <td>{copy.years.universe}</td>
              {first.map((row) => (
                <td key={row.year}>{percent(row.universe_return)}</td>
              ))}
            </tr>
          ) : null}
          {measured.map((run) => (
            <tr key={run.run_id}>
              <td>{run.candidate?.name ?? copy.backtest}</td>
              {first.map((row) => {
                const year = run.evidence!.years!.find((item) => item.year === row.year);
                return <td key={row.year}>{year ? `${percent(year.net_return)}${sameDays ? "" : copy.years.universeIn(percent(year.universe_return))}` : "—"}</td>;
              })}
            </tr>
          ))}
        </tbody>
      </table>
      </TableViewport>
      {partial.length ? <p className="muted" style={{ margin: "6px 0 0" }}>{copy.years.partYears(partial.map((row) => copy.years.partYear(row.year, row.start.slice(0, 10), row.end.slice(0, 10))).join(joins.list))}</p> : null}
    </>
  );
}

const REFIT_POLICY: Record<Refits["policy"], string> = copy.refitPolicy;

/** A candidate's formulas, verbatim, then how it is built. */
type FormulaParts = { inputs: boolean; definitions: boolean; construction: boolean; refits: boolean };
const EVERY_PART: FormulaParts = { inputs: true, definitions: true, construction: true, refits: true };

/** The parts of a formula that every strategy compared shares, shown once above the comparison so that each row shows
 * only what differs from the others. */
function sharedParts(candidates: Candidate[]): FormulaParts {
  const same = (pick: (candidate: Candidate) => unknown) => candidates.length > 1 && candidates.every((candidate) => JSON.stringify(pick(candidate)) === JSON.stringify(pick(candidates[0]!)));
  const defined = candidates.some((candidate) => Object.keys(candidate.definitions ?? {}).length);
  return { inputs: same((candidate) => candidate.inputs), definitions: defined && same((candidate) => candidate.definitions ?? {}), construction: same((candidate) => candidate.construction), refits: false };
}

function Formula({ candidate, parts = EVERY_PART }: { candidate: Candidate; parts?: FormulaParts }) {
  const refits = parts.refits ? candidate.refits : undefined;
  const construction = candidate.construction ? localizeConstruction(candidate.construction) : "";
  return (
    <div className="formula">
      {parts.inputs
        ? candidate.inputs.map((input, index) => {
            const label = candidate.describes?.[index] || humanFactorTitle(input);
            return (
              // Human-readable factor title leads by default; raw Qlib expression stays accessible inside Technical definition (RAQS-U09b).
              <div key={index} className="formula-entry">
                <div className="formula-described">{label}</div>
                {input && input.trim() !== label.trim() ? (
                  <details className="formula-tech-def" onClick={(event) => event.stopPropagation()}>
                    <summary>{copy.technicalDefinition}</summary>
                    <code className="formula-code">{input}</code>
                  </details>
                ) : null}
              </div>
            );
          })
        : null}
      {parts.definitions
        ? Object.entries(candidate.definitions ?? {}).map(([field, text]) => (
            <div key={field}>
              <code>${field}</code>{common.colon}{text ?? copy.customField}
            </div>
          ))
        : null}
      {parts.construction && construction ? <div className="formula-construction">{construction}</div> : null}
      {refits?.no_direction ? (
        <div>
          {copy.noDirection(refits.no_direction, refits.refits, REFIT_POLICY[refits.policy])}
        </div>
      ) : null}
    </div>
  );
}
export type Report = {
  reference?: { status: string; requested: string | null; effective: string | null } | null;
  study_id: string;
  kind: string;
  title: string | null;
  state: string;
  created: number;
  experiments: number;
  narrative: { verdict?: string; findings?: string[]; limitations?: string[]; next_steps?: string[] };
  narrative_version?: number;
  thread?: {
    versions: { study_id: string; title: string | null; state: string; created: number; experiments: number; verdict: string | null }[];
    position: number;
    experiments_total: number;
    /** What this version changed from the one before it, from the two studies' records. */
    changes?: { what: string; now: string; was: string; added?: string[]; dropped?: string[] }[];
  };
  /** Earlier experiments a selection here counts, by where they come from. */
  trials?: { thread: number; project: number; lineage: number; factors?: number; total: number };
  projects?: string[];
  /** Earlier sealed evaluations, by other studies, on the same data and holdout window. */
  holdout_history?: { study_id: string; run_id?: string; title: string | null; projects: string[]; evaluated: number }[];
  /** Strategy records followed on the holdout's days: named, and they do not make the check reused (platform design §51). */
  holdout_followed?: { study_id: string; title: string | null }[];
  audit: ReportAuditRecord;
  /** Where the study was started, and the strategies saved from it with where each stands. */
  conversation?: string | null;
  /** The strategy versions it set out to improve, and the improvement round it is. */
  works_on?: { strategy: string; name: string; version: number | null }[];
  round?: { number: number; strategy: string; name: string } | null;
  strategies?: { proposal_id: string; strategy: string; name: string; state: "waiting" | "adopted" | "declined" | "replaced"; is_update?: boolean }[];
  setup?: ReportSetupData;
  runs?: Run[];
  featured_run?: string | null;
  featured_reason?: string | null;
  acceptance?: {
    artifact_id: string;
    metrics: Metrics;
    account: Account | null;
    internal_reconciliation?: ReconciliationRecord | null;
    delisting_settlements?: DelistingSettlementsPayload;
  } | null;
  holdout_budget?: {
    m_holdout: number;
    m_max: number;
    remaining?: number;
    search_contaminated?: boolean;
    exhausted?: boolean;
  } | null;
  stage_d_warnings?: string[];
  stage_d_warning_items?: { code: string; [k: string]: unknown }[];
  selection?: {
    pbo: number | null;
    pbo_status?: string | null;
    purge_bars?: number | null;
    embargo_bars?: number | null;
    n_eff_active?: number | null;
    dsr_active?: number | null;
    dsr_active_status?: string | null;
    dsr: {
      probability?: number | null;
      trials_raw?: number | null;
      assumed_independent_trials?: number | null;
      trials_effective?: number | null;
      effective_trials_used?: number | null;
      n_eff_active?: number | null;
      dsr_active?: number | null;
      dsr_active_status?: string | null;
    } | null;
    effective_trials?: { status?: string; n_raw?: number; n_eff?: number | null } | null;
    verdict?: { status: "measured_ok" | "adverse" | "uncomputable"; claims_robustness?: boolean; proof_required?: boolean; reasons?: string[] } | null;
    ledger_summary?: { total_raw: number; unique_candidates: number; by_status: { completed: number; below_threshold: number; failed: number; cancelled: number; abandoned: number; running: number } } | null;
    cohort_size: number;
    walk_forward?: WalkForward | null;
  } | null;
  budget?: { experiments: number; used: number; runs?: { purpose: string; status: string; count: number }[] };
  /** The study's next version measured beside the version in use on its test once the report was written. */
  afterwards?: {
    strategy: string;
    state: string;
    window: [string, string];
    verdict: { better: boolean; reasons: string[]; better_means: string };
    in_use: { net_return: number | null; excess_return: number | null; max_drawdown: number | null };
    candidate: { net_return: number | null; excess_return: number | null; max_drawdown: number | null };
  } | null;
};

const METRIC: Record<string, string> = { ...copy.metric, ic: "IC", rank_ic: "Rank IC" };

const span = (pair: [string, string]) => joins.range(pair[0], pair[1]);
/** The featured strategy's growth after costs over the search period, drawn small beside its figures from the run's own
 * equity record (§142 round two); rise or fall takes the user's colors. Nothing is drawn from fewer than two points. */
function Sparkline({ account }: { account: Account }) {
  // An SVG reference cannot hold React's colons.
  const id = `spark${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const points = account.equity.map((row) => row.strategy).filter((value) => Number.isFinite(value));
  if (points.length < 2) return null;
  const low = Math.min(...points), high = Math.max(...points), range = high - low || 1, width = 184, height = 52;
  const path = points.map((value, index) => `${index ? "L" : "M"}${((index / (points.length - 1)) * width).toFixed(1)} ${(height - 4 - ((value - low) / range) * (height - 10)).toFixed(1)}`).join("");
  const rising = points.at(-1)! >= points[0]!;
  const from = account.equity[0]!.date, to = account.equity.at(-1)!.date;
  return <svg className={`report-key-spark ${rising ? "rise" : "fall"}`} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={(rising ? copy.sparkHigher : copy.sparkLower)(from, to)}>
    <defs><linearGradient id={id} x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="currentColor" stopOpacity=".28" /><stop offset="1" stopColor="currentColor" stopOpacity="0" /></linearGradient></defs>
    <path d={`${path}L${width} ${height}L0 ${height}Z`} fill={`url(#${id})`} />
    <path d={path} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round" />
  </svg>;
}

/** The study's headline figures under its conclusion (§142), each beside the period it was measured on: the strategy
 * the report features (the one asked for, else the selected one, else the top search variant) on the search period, then the holdout, which says when it was not evaluated rather than borrowing the search
 * period's number. The same figures and formats as the strategy section below. */
function KeyFigures({ report, run }: { report: Report; run: Run }) {
  const metrics = run.metrics!;
  const holdout = report.acceptance?.metrics;
  const windows = report.setup?.windows;
  const unpromoted = isUnpromotedSpotlight(report, run);
  return <div className="report-key-figures" aria-label={copy.keyFigures}>
    <div className="report-key-period">
      <span className="report-key-kicker">
        {run.candidate?.name ? `${run.candidate.name} · ` : ""}
        {copy.searchPeriod}{windows ? ` · ${span(windows.search)}` : ""}
        {unpromoted ? <span className="badge warn" data-unpromoted-spotlight="true" style={{ marginLeft: 6 }}>{copy.bestSearchUnpromoted}</span> : null}
      </span>
      <div className="report-key-row">
        <Metric label={copy.netAfterCosts} term="net_return" value={percent(metrics.net_return)} />
        <Metric label={copy.sharpe} term="sharpe" value={number(metrics.sharpe, 2)} />
        <Metric label={copy.maxDrawdown} term="max_drawdown" value={percent(metrics.max_drawdown)} />
        {run.account ? <Sparkline account={run.account} /> : null}
      </div>
    </div>
    <div className={`report-key-period holdout${holdout ? "" : " absent"}`}>
      <span className="report-key-kicker">{copy.holdout}{windows ? ` · ${span(windows.acceptance)}` : ""}</span>
      <div className="report-key-row">
        {holdout ? <Metric label={copy.netAfterCosts} term="net_return" value={percent(holdout.net_return)} /> : <div className="metric"><span className="value">{copy.notEvaluated}</span><span className="label">{copy.searchAlone}</span></div>}
      </div>
    </div>
  </div>;
}

/** The holdout replay in one sentence, read beside the conclusion: the study never sees the holdout, so its conclusion
 * covers the search period only, and the replay, run after it, can overturn it. */
export const holdoutText = (report: Report) => {
  if (!report.acceptance || !report.setup) return null;
  const benchmark = report.acceptance.account?.benchmark_return;
  const reused = report.holdout_history?.length
    ? copy.holdoutReused
    : report.holdout_followed?.length
      ? copy.holdoutFollowed
      : "";
  return copy.holdoutLine(span(report.setup.windows.acceptance), percent(report.acceptance.metrics.net_return), benchmark == null ? "" : copy.holdoutAgainst(percent(benchmark)), reused);
};
/** A difference in percentage points with its sign. */
/** A small return keeps a third decimal so it does not round to zero. */
const fine = (value: number) => percent(value, Math.abs(value) < 0.001 ? 3 : 2);
const money = (value: number | null | undefined, digits = 0) => (value == null || !Number.isFinite(value) ? "—" : `${value < 0 ? "−" : ""}¥${number(Math.abs(value), digits)}`);

/** A time series as a line; percent formats the axis and tooltip as percentages. */
function line(rows: { date: string; value: number | null }[], name: string, options: { percent?: boolean; area?: boolean; color?: string; digits?: number } = {}): EChartsOption {
  const color = roles();
  const option = base();
  const format = (v: number) => (options.percent ? percent(v, options.digits ?? 1) : number(v, options.digits ?? 2));
  const tint = options.color ?? color.series1;
  return {
    ...option,
    grid: { left: 56, right: 24, top: 16, bottom: 36 },
    tooltip: { ...(option.tooltip as object), valueFormatter: (v) => format(v as number) },
    xAxis: { ...(option.xAxis as object), data: rows.map((row) => row.date) },
    yAxis: { ...(option.yAxis as object), axisLabel: { color: color.muted, formatter: format } },
    series: [{ name, type: "line", data: rows.map((row) => row.value), showSymbol: false, lineStyle: { width: 2, color: tint }, itemStyle: { color: tint }, ...(options.area ? { areaStyle: { color: tint, opacity: 0.12 } } : {}) }],
  };
}

/** Observed values as bars, positive and negative in their own colors. */
function bars(rows: { date: string; value: number | null }[], name: string, digits = 2): EChartsOption {
  const color = roles();
  const option = base();
  const format = (v: number) => percent(v, digits);
  return {
    ...option,
    grid: { left: 56, right: 24, top: 16, bottom: 36 },
    tooltip: { ...(option.tooltip as object), valueFormatter: (v) => fine(v as number) },
    xAxis: { ...(option.xAxis as object), data: rows.map((row) => row.date) },
    yAxis: { ...(option.yAxis as object), scale: false, axisLabel: { color: color.muted, formatter: (v: number) => format(v) } },
    series: [{ name, type: "bar", barMaxWidth: 10, data: rows.map((row) => ({ value: row.value, itemStyle: { color: (row.value ?? 0) >= 0 ? color.series1 : color.negative } })) }],
  };
}

/** Growth of 1 with its recorded reference; screen and export keep the same basis and values. */
export function curve(account: Account, name: string, referenceStatus?: unknown): EChartsOption {
  const color = roles();
  const option = base();
  // The deepest drawdown from the account's own drawdown record, shaded where it happened (§145).
  const deepest = deepestDrawdown(account.drawdown);
  return {
    ...option,
    legend: { type: "scroll", top: 0, left: 56, right: 24, icon: "roundRect", itemWidth: 14, itemHeight: 3, textStyle: { color: color.muted, width: 180, overflow: "truncate" } },
    grid: { ...(option.grid as object), top: 40 },
    xAxis: { ...(option.xAxis as object), data: account.equity.map((row) => row.date) },
    yAxis: { ...(option.yAxis as object), axisLabel: { color: color.muted, formatter: (v: number) => v.toFixed(2) } },
    tooltip: { ...(option.tooltip as object), valueFormatter: (v) => (v as number).toFixed(3) },
    series: [
      { name, type: "line", data: account.equity.map((row) => row.strategy), symbol: "none", lineStyle: { width: 2, color: color.series1 }, itemStyle: { color: color.series1 }, areaStyle: areaFill(color.series1),
        ...(deepest ? { markArea: { silent: true, itemStyle: { color: color.negative, opacity: 0.08 }, label: { show: true, position: "insideTop", color: color.muted, fontSize: 11, distance: 6 }, data: [[{ name: copy.deepestDrawdown, xAxis: deepest.from }, { xAxis: deepest.to }]] } } : {}) },
      { name: referenceCurveName(account.benchmark, referenceStatus), type: "line", data: account.equity.map((row) => row.benchmark), symbol: "none", lineStyle: { width: 1.5, color: color.muted, type: "dashed" }, itemStyle: { color: color.muted } },
    ],
  };
}

/** Mean forward return of each signal group, lowest signal first. */
function groups(measured: Diagnostics, periods: (count: number) => string): EChartsOption {
  const color = roles();
  const option = base();
  // Short horizons give small returns: keep enough decimals that the bars' axis stays readable.
  const largest = Math.max(...measured.groups.map((row) => Math.abs(row.mean_forward_return ?? 0)));
  const digits = largest < 0.01 ? 2 : 1;
  return {
    ...option,
    grid: { left: 56, right: 24, top: 16, bottom: 36 },
    tooltip: { ...(option.tooltip as object), trigger: "axis", valueFormatter: (v) => percent(v as number) },
    xAxis: { ...(option.xAxis as object), data: measured.groups.map((row, index) => (index === 0 ? copy.lowest : index === measured.groups.length - 1 ? copy.highest : copy.group(row.group))) },
    yAxis: { ...(option.yAxis as object), scale: false, axisLabel: { color: color.muted, formatter: (v: number) => percent(v, digits) } },
    series: [
      {
        name: copy.meanReturnNext(periods(measured.horizon)),
        type: "bar",
        barMaxWidth: 36,
        data: measured.groups.map((row) => ({ value: row.mean_forward_return, itemStyle: { color: (row.mean_forward_return ?? 0) >= 0 ? color.series1 : color.negative, borderRadius: [4, 4, 0, 0] } })),
      },
    ],
  };
}

function icOverTime(measured: Diagnostics): EChartsOption | undefined {
  if (!measured.ic_series?.length) return undefined;
  const option = bars(measured.ic_series.map((row) => ({ date: row.date, value: row.ic })), copy.icOverTime, 0);
  return { ...option, yAxis: { ...(option.yAxis as object), axisLabel: { color: roles().muted, formatter: (v: number) => v.toFixed(2) } }, tooltip: { ...(option.tooltip as object), valueFormatter: (v: unknown) => (v as number).toFixed(3) } } as EChartsOption;
}

export const rollingWindowLabel = (count: number) => copy.rollingWindow(number(count, 0));
function profileCharts(performance: Performance) {
  return {
    rolling: performance.rolling.series.length > 1 ? () => line(performance.rolling.series.map((row) => ({ date: row.date, value: row.sharpe })), copy.rollingSharpeOf(rollingWindowLabel(performance.rolling.window))) : undefined,
    cash: performance.exposure.length ? () => line(performance.exposure.map((row) => ({ date: row.date, value: row.cash })), copy.cashWeight, { percent: true, area: true }) : undefined,
    turnover: performance.activity.length ? () => bars(performance.activity.map((row) => ({ date: row.date, value: row.turnover })), copy.turnoverPerBar, 0) : undefined,
  };
}

/** The page's figure builders, evaluated in the export's paper theme. No series or metric is recomputed. */
export type ReportFigure = { section: "signal" | "strategy" | "profile" | "holdout"; caption: string; build(): EChartsOption };
export function reportFigures(report: Report): ReportFigure[] {
  const figures: ReportFigure[] = [];
  const periods = periodsOf(report.setup?.data.frequency);
  const signal = report.runs?.find((run) => run.diagnostics);
  if (signal?.diagnostics) {
    const measured = signal.diagnostics;
    const label = signal.candidate?.name ?? copy.signal;
    if (measured.ic_series?.length) figures.push({ section: "signal", caption: `${label} · ${caption(FIGURE.ic(measured, periods))}`, build: () => icOverTime(measured)! });
    if (measured.groups.length) figures.push({ section: "signal", caption: `${label} · ${caption(FIGURE.groups(measured, periods))}`, build: () => groups(measured, periods) });
  }
  const featured = report.runs?.find((run) => run.account);
  if (featured?.account) {
    const account = featured.account;
    const name = featured.candidate?.name ?? copy.strategy;
    if (account.equity.length) figures.push({ section: "strategy", caption: `${name} · ${caption(FIGURE.growth(account))} · ${copy.withReference(comparisonReference(report).name)}`, build: () => curve(account, name, featured.performance?.relative.status) });
    if (account.drawdown.length) figures.push({ section: "strategy", caption: `${name} · ${FIGURE.drawdown} · ${copy.figures.searchDates(dates(account.drawdown))}`, build: () => line(account.drawdown.map((row) => ({ date: row.date, value: row.drawdown })), copy.drawdown, { percent: true, area: true, color: roles().negative }) });
    if (featured.performance) {
      const charts = profileCharts(featured.performance);
      const performance = featured.performance;
      if (charts.rolling) figures.push({ section: "profile", caption: `${name} · ${caption(FIGURE.rolling(performance))}`, build: charts.rolling });
      if (charts.cash) figures.push({ section: "profile", caption: `${name} · ${caption(FIGURE.cash(performance))}`, build: charts.cash });
      if (charts.turnover) figures.push({ section: "profile", caption: `${name} · ${caption(FIGURE.turnover(performance))}`, build: charts.turnover });
    }
  }
  if (report.acceptance?.account?.equity.length) {
    const account = report.acceptance.account;
    figures.push({ section: "holdout", caption: caption(FIGURE.holdout(account)), build: () => curve(account, copy.selectedOutOfSample) });
  }
  return figures;
}

/** Labelled values in a compact grid, for the parts of a report a reader scans rather than reads. */
/** The first and last dates a figure actually plots, read from its own rows. */
const plotted = (rows: readonly { date: string }[] | undefined) => rows?.length ? joins.range(rows[0]!.date, rows.at(-1)!.date) : undefined;

/** Each figure's title and note, shared by the page and the export, so both say what is plotted and over which dates. */
type FigureText = { title: string; note?: string | undefined };
const dates = (rows: readonly { date: string }[] | undefined) => plotted(rows) ?? copy.datesNotRecorded;
const FIGURE = {
  ic: (measured: Diagnostics, periods: (count: number) => string): FigureText => ({ title: copy.figures.icTitle(periods(measured.horizon)), note: copy.figures.icNote(dates(measured.ic_series)) }),
  groups: (measured: Diagnostics, periods: (count: number) => string): FigureText => ({ title: copy.figures.groupsTitle(periods(measured.horizon)), note: copy.figures.groupsNote }),
  growth: (account: Account): FigureText => ({ title: copy.figures.growthTitle, note: [copy.figures.searchDates(dates(account.equity)), drawdownNote(deepestDrawdown(account.drawdown))].filter(Boolean).join(" · ") }),
  drawdown: copy.figures.drawdownTitle,
  rolling: (performance: Performance): FigureText => ({ title: copy.figures.rollingTitle, note: copy.figures.rollingNote(rollingWindowLabel(performance.rolling.window), dates(performance.rolling.series)) }),
  cash: (performance: Performance): FigureText => ({ title: copy.cashWeight, note: copy.figures.cashNote(dates(performance.exposure)) }),
  turnover: (performance: Performance): FigureText => ({ title: copy.turnoverPerBar, note: plotted(performance.activity) }),
  holdout: (account: Account): FigureText => ({ title: copy.figures.holdoutTitle, note: [copy.figures.holdoutNote(dates(account.equity)), drawdownNote(deepestDrawdown(account.drawdown))].filter(Boolean).join(" · ") }),
};
const caption = (text: FigureText) => (text.note ? `${text.title} · ${text.note}` : text.title);

function Facts({ items }: { items: [string, ReactNode][] }) {
  return (
    <dl className="facts grid-facts">
      {items.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Track the reading line in the report's own scrolling container, without rewriting history or moving the page. */
function ReportNavigation({ sections }: { sections: readonly (readonly [string, string])[] }) {
  const nav = useRef<HTMLElement>(null);
  const [active, setActive] = useState(sections[0]?.[0] ?? "");
  const current = sections.some(([id]) => id === active) ? active : sections[0]?.[0];
  useEffect(() => {
    const bar = nav.current;
    const root = bar?.closest<HTMLElement>(".reading-canvas-body, .main");
    if (!bar || !root) return;
    const nodes = sections.flatMap(([id]) => {
      const element = root.querySelector<HTMLElement>(`#${id}`);
      return element ? [{ id, element }] : [];
    });
    let frame = 0;
    const measure = () => {
      frame = 0;
      const first = nodes[0];
      if (!first) return;
      const margin = Number.parseFloat(getComputedStyle(first.element).scrollMarginTop) || 0;
      const line = root.getBoundingClientRect().top + Math.max(bar.getBoundingClientRect().height + 16, margin) + 1;
      let next = first.id;
      for (const node of nodes) if (node.element.getBoundingClientRect().top <= line) next = node.id;
      if (root.scrollTop > 0 && root.scrollTop + root.clientHeight >= root.scrollHeight - 2) next = nodes.at(-1)!.id;
      setActive(previous => previous === next ? previous : next);
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(measure); };
    const size = new ResizeObserver(schedule);
    size.observe(root);
    size.observe(bar);
    const page = bar.closest(".page");
    if (page) size.observe(page);
    for (const node of nodes) size.observe(node.element);
    root.addEventListener("scroll", schedule, { passive: true });
    schedule();
    return () => {
      root.removeEventListener("scroll", schedule);
      size.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [sections]);
  useEffect(() => {
    const bar = nav.current;
    const selected = bar?.querySelector<HTMLElement>('[aria-current="location"]');
    if (!bar || !selected) return;
    const box = bar.getBoundingClientRect(), item = selected.getBoundingClientRect();
    if (item.left < box.left + 6) bar.scrollLeft -= box.left + 6 - item.left;
    else if (item.right > box.right - 6) bar.scrollLeft += item.right - box.right + 6;
  }, [current]);
  return <nav ref={nav} className="report-nav" aria-label={copy.sectionsLabel}>{sections.map(([section, label]) => <a key={section} href={`#${section}`} aria-current={current === section ? "location" : undefined} onClick={() => setActive(section)}>{label}</a>)}</nav>;
}

export function Report({ id, run }: { id: string; run?: string }) {
  const appearance = useAppearance();
  useEffect(() => { preloadChartRuntime(); }, []);
  const report = useLoad(get<Report>(`/api/studies/${id}/report${run ? `?run=${encodeURIComponent(run)}` : ""}`), [id, run]);
  const [guideOpen, setGuideOpen] = useViewState(`report:${id}:figure-guide`, () => false);
  const go = useNavigator();
  const value = report.value;
  // A study under way changes by itself: read it again until it ends, so its conclusion appears here.
  const underWay = value !== undefined && !["completed", "failed", "budget_exhausted", "cancelled"].includes(value.state);
  useEffect(() => {
    if (!underWay) return;
    const timer = setInterval(() => { if (document.visibilityState === "visible") report.reload(); }, 5000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [underWay]);
  // The engine attaches the full profile to the run asked for, else the nominated run, else the only strategy.
  const featured = value?.runs?.find((item) => item.account);
  const frozen = value?.audit.request as { dataset?: string; protocol?: { performance?: PerformanceSettings; sell_tax?: string } } | undefined;
  const performanceSettings = frozen?.protocol?.performance;
  const reference = value ? comparisonReference(value) : referenceReading(undefined);
  const selection = useRef(0);
  const [readingRun, setReadingRun] = useState<{ id: string; run: string; kind: "signal" | "backtest"; error?: unknown }>();
  useEffect(() => {
    selection.current++;
    setReadingRun(undefined);
    return () => { selection.current++; };
  }, [id, run]);
  const show = async (runId: string) => {
    const attempt = ++selection.current;
    if (runId === run) { setReadingRun(undefined); return; }
    const kind = value?.runs?.find(item => item.run_id === runId)?.purpose === "factor" ? "signal" : "backtest";
    setReadingRun({ id, run: runId, kind });
    try {
      // Keep the current report and keyboard target until this different view is ready in the shared cache.
      await fetchQuery(get<Report>(`/api/studies/${id}/report?run=${encodeURIComponent(runId)}`));
      if (selection.current !== attempt) return;
      setReadingRun(undefined);
      go({ page: "study", params: { id, run: runId } }, true);
    } catch (error) {
      if (selection.current === attempt) setReadingRun({ id, run: runId, kind, error });
    }
  };
  const searchCurve = useMemo(() => (featured?.account ? curve(featured.account, (featured.nominated ? copy.selectedNamed : copy.strategyNamed)(featured.candidate?.name ?? ""), featured.performance?.relative.status) : undefined), [featured, appearance]);
  const searchDrawdown = useMemo(() => (featured?.account ? line(featured.account.drawdown.map((row) => ({ date: row.date, value: row.drawdown })), copy.drawdown, { percent: true, area: true, color: roles().negative }) : undefined), [featured, appearance]);
  const acceptanceCurve = useMemo(() => (value?.acceptance?.account ? curve(value.acceptance.account, copy.selectedOutOfSample) : undefined), [value, appearance]);
  // A study started without a title is titled with its question, as far as the list names it (raqs/studies.py `row`).
  const title = value ? value.title ?? headline(value.audit.objective, 120) : common.pages.study;
  const metric = value?.setup?.objective.metric;
  const signals = value?.runs?.filter((item) => item.diagnostics) ?? [];
  const diagnosed = signals.find((item) => item.run_id === run) ?? signals.at(-1);
  const strategies = value?.runs?.filter((item) => item.purpose !== "factor") ?? [];
  const nominated = strategies.find((item) => item.nominated);
  const several = strategies.filter((item) => item.metrics).length > 1;
  const detailRef = useRef<HTMLElement>(null);
  // A run asked for via ?run= (from a citation, factor, or comparison row) scrolls straight to its section once loaded:
  // factor runs land on Signal diagnostics (#report-signals); strategy runs land on the detail card or #report-strategy.
  useEffect(() => {
    if (!run || !value || value.study_id !== id) return;
    const behavior = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
    if (diagnosed?.run_id === run) {
      document.getElementById("report-signals")?.scrollIntoView({ block: "start", behavior });
    } else if (featured?.run_id === run) {
      (detailRef.current ?? document.getElementById("report-strategy"))?.scrollIntoView({ block: "start", behavior });
    }
  }, [id, run, value?.study_id, diagnosed?.run_id, featured?.run_id]);
  const saveStrategy = value?.state === "completed" ? <SaveStrategy studyId={value.study_id} saved={value.strategies ?? []} onSaved={() => report.reload()} {...(featured?.run_id ? { runId: featured.run_id } : {})} /> : undefined;
  const hasDiagnostics = Boolean(diagnosed?.diagnostics);
  const hasStrategyMetrics = strategies.some((item) => item.metrics);
  const hasHoldout = Boolean(value?.acceptance || (value?.state === "completed" && nominated));
  const hasSetup = Boolean(value?.setup);
  const hasBudget = Boolean(value?.budget);
  const hasLimitations = Boolean(value?.narrative.limitations?.length || value?.narrative.next_steps?.length);
  const hasValue = Boolean(value);
  // Stabilize sections array identity so ReportNavigation's ResizeObserver never tears down on local state changes (DTS-R-UX-10).
  const sections = useMemo<[string, string][]>(() => {
    if (!hasValue) return [];
    const list: [string, string][] = [["report-conclusion", copy.sections.conclusion]];
    if (hasSetup) list.push(["report-setup", copy.sections.setup]);
    if (hasDiagnostics) list.push(["report-signals", copy.sections.signal]);
    if (hasStrategyMetrics) list.push(["report-strategy", copy.sections.strategy]);
    if (hasHoldout) list.push(["report-holdout", copy.sections.holdout]);
    if (hasBudget) list.push(["report-robustness", copy.sections.search]);
    if (hasLimitations) list.push(["report-limitations", copy.sections.limitations]);
    list.push(["report-audit", copy.sections.sources]);
    return list;
  }, [hasValue, hasSetup, hasDiagnostics, hasStrategyMetrics, hasHoldout, hasBudget, hasLimitations]);
  const names = useProjectNames();
  const started = useConversations().get(value?.conversation ?? "");
  const readingFeedback = readingRun?.id === id ? readingRun.error ? <div className="stack" style={{ gap: 8, marginBottom: 12 }}>
    <ErrorNote error={readingRun.error} />
    <button className="button secondary small" onClick={() => void show(readingRun.run)}>{readingRun.kind === "signal" ? copy.retrySignal : copy.retryBacktest}</button>
  </div> : <p className="faint" role="status">{readingRun.kind === "signal" ? copy.loadingSignal : copy.loadingBacktest}</p> : null;
  const periods = periodsOf(value?.setup?.data.frequency);
  // One strategy's account in full, and the strategies side by side: both layouts below use them.
  const account = featured ? (
    <>
      {featured.metrics ? (
        <div className="metrics">
          <Metric label={copy.netReturn} term="net_return" value={percent(featured.metrics.net_return)} />
          <Metric label={referenceCurveName(featured.account?.benchmark ?? null, featured.performance?.relative.status)} value={percent(featured.account?.benchmark_return)} />
          <Metric label={copy.relativeReturn} term="relative_return" value={signed(featured.performance?.relative.relative_wealth_return as number | null)} />
          <Metric label={copy.sharpe} term="sharpe" value={number(featured.metrics.sharpe, 2)} />
          <Metric label={copy.maxDrawdown} term="max_drawdown" value={percent(featured.metrics.max_drawdown)} />
          <Metric {...turnoverTile(featured.metrics)} term="turnover" />
        </div>
      ) : null}
      {featured.performance?.checks && (!featured.performance.checks.reconciliation || featured.performance.checks.constraints === false) ? <div className="note warn report-checks" role="note">
        {!featured.performance.checks.reconciliation ? <p>{copy.notReconciled}</p> : null}
        {featured.performance.checks.constraints === false ? <p>{copy.breachesRecorded(featured.performance.checks.breaches)}</p> : null}
      </div> : null}
      {searchCurve || searchDrawdown ? <Figure {...(featured.account ? FIGURE.growth(featured.account) : { title: copy.figures.growthTitle })}>
        {searchCurve ? <Chart option={searchCurve} label={copy.equityLabel} /> : null}
        {searchDrawdown ? <><FigurePanel label={FIGURE.drawdown} /><Chart option={searchDrawdown} height={150} label={copy.drawdownLabel} /></> : null}
      </Figure> : null}
      {featured.performance ? <Details key={`${id}:profile`} title={copy.profileDetails}><Profile performance={featured.performance} settings={performanceSettings} /></Details> : null}
      {(() => {
        const recon = featured.internal_reconciliation;
        const delistCnt = delistingSettlementCount(featured.delisting_settlements);
        if (!recon && delistCnt === 0) return null;
        const reconFailed = recon ? (recon.numeric_checks_passed === false || recon.passed === false || (recon.exception_count ?? 0) > 0) : false;
        const maxDiff = recon ? (recon.ledger_reconciliation?.max_cash_residual ?? recon.max_cash_residual ?? recon.max_abs_diff) : undefined;
        return (
          <div className="stack" style={{ gap: 6, marginTop: 10 }} data-reconciliation-summary="true">
            {recon ? (
              <div className={`verdict-line ${reconFailed ? "warn" : "plain"}`}>
                <span className="dot" />
                <span>
                  {reconFailed
                    ? wave3.report.reconMismatch(typeof maxDiff === "number" ? wave3.report.maxDiff(maxDiff.toExponential(2)) : "")
                    : wave3.report.reconVerified(typeof maxDiff === "number" ? wave3.report.maxDiff(maxDiff.toExponential(2)) : "")}
                </span>
              </div>
            ) : null}
            {delistCnt > 0 ? (
              <div className="note warn" role="note" data-delisting-settlements="true">
                {wave3.report.delistingSettlements(delistCnt)}
              </div>
            ) : null}
          </div>
        );
      })()}
      <StressTestPanel key={featured.run_id} studyId={id} runId={featured.run_id} artifactId={featured.artifact_id} />
      {featured.artifact_id ? <Details key={`${id}:trades`} title={copy.tradesDetails}><Ledger key={featured.artifact_id} artifact={featured.artifact_id} dataset={frozen?.dataset} runId={featured.run_id} /></Details> : null}
    </>
  ) : null;
  const listed = strategies.filter((run) => run.metrics);
  const candidates = listed.map((run) => run.candidate).filter((candidate): candidate is Candidate => !!candidate);
  const shared = candidates.length === listed.length ? sharedParts(candidates) : { ...EVERY_PART, inputs: false, definitions: false, construction: false };
  const differs: FormulaParts = { inputs: !shared.inputs, definitions: !shared.definitions, construction: !shared.construction, refits: true };
  const comparison = (
    <>
      {shared.inputs || shared.definitions || shared.construction ? (
        <div className="muted" style={{ marginBottom: 8 }}>
          {copy.everyStrategy}
          <Formula candidate={candidates[0]!} parts={shared} />
        </div>
      ) : null}
      {readingRun?.kind === "backtest" ? readingFeedback : null}
      <TableViewport label={copy.candidatesLabel}>
      <table className="table comparison-table">
        <thead>
          <tr>
            <th>{copy.strategy}</th>
            <th className="num"><Term name="net_return">{copy.netReturn}</Term></th>
            <th className="num">{reference.label}</th>
            <th className="num"><Term name="sharpe">{copy.sharpe}</Term></th>
            <th className="num">{reference.aheadLabel}</th>
            {strategies.some((run) => run.evidence?.featured_ahead != null) ? <th className="num">{copy.selectedAhead}</th> : null}
            <th className="num"><Term name="max_drawdown">{copy.maxDrawdown}</Term></th>
            <th className="num">{copy.cash}</th>
            <th className="num">{copy.costs}</th>
          </tr>
        </thead>
        <tbody>
          {strategies.filter((run) => run.metrics).map((run) => (
            <tr key={run.run_id} className={run.run_id === featured?.run_id ? "clickable selected" : "clickable"} onClick={() => void show(run.run_id)}>
              <td className="wrap">
                <button className="link-button report-candidate-button" aria-label={copy.viewBacktest(run.candidate?.name ?? copy.backtest)} aria-pressed={run.run_id === featured?.run_id} onClick={(event) => { event.stopPropagation(); void show(run.run_id); }}>{run.candidate?.name ?? copy.backtest}</button>
                {run.in_use ? <span className="badge" style={{ marginLeft: 6 }}>{copy.versionInUse}</span> : null}
                {run.nominated ? <span className="history-current" style={{ marginLeft: 6 }}>{copy.selected}</span> : null}
                {!run.nominated && value && isUnpromotedSpotlight(value, run) ? (
                  <span className="badge warn" data-unpromoted-spotlight="true" style={{ marginLeft: 6 }}>{copy.bestSearchUnpromoted}</span>
                ) : null}
                {run.candidate ? <Formula candidate={run.candidate} parts={differs} /> : null}
              </td>
              <td className="num">
                {percent(run.metrics?.net_return)}
                {run.evidence?.net_return_double_costs != null ? <div className="faint">{copy.atDoubleCosts(percent(run.evidence.net_return_double_costs))}</div> : null}
              </td>
              <td className="num">{percent(run.metrics?.excess_return)}</td>
              <td className="num">
                {number(run.metrics?.sharpe, 2)}
                {run.evidence?.sharpe_interval ? <div className="faint">{copy.range90(number(run.evidence.sharpe_interval[0], 2), number(run.evidence.sharpe_interval[1], 2))}</div> : null}
              </td>
              <td className="num">{run.evidence?.ahead_of_universe != null ? percent(run.evidence.ahead_of_universe, 0) : "—"}</td>
              {strategies.some((item) => item.evidence?.featured_ahead != null) ? (
                <td className="num">
                  {run.evidence?.featured_ahead != null ? percent(run.evidence.featured_ahead, 0) : "—"}
                  {run.evidence?.featured_difference ? <div className="faint">{copy.lead(leadText(run.evidence.featured_difference, metric))}</div> : null}
                </td>
              ) : null}
              <td className="num">{percent(run.metrics?.max_drawdown)}</td>
              <td className="num">
                {run.evidence?.cash_weight ? percent(run.evidence.cash_weight.mean, 1) : "—"}
                {run.evidence?.cash_weight ? <div className="faint">{copy.atMost(percent(run.evidence.cash_weight.max, 1))}</div> : null}
              </td>
              <td className="num">{money(run.metrics?.total_execution_cost)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      </TableViewport>
      <p className="muted" style={{ margin: "8px 0 0" }}>
        {reference.description}{referenceReturnText(strategies, reference.name)}
      </p>
      <Details title={copy.guide.title} open={guideOpen} onOpenChange={setGuideOpen}>
        <dl className="facts report-figure-guide">
          <dt>{reference.label}</dt><dd>{copy.guide.relative(reference.name)}</dd>
          <dt>{copy.guide.sharpeTerm}</dt><dd>{copy.guide.sharpe}</dd>
          <dt>{reference.aheadLabel}</dt><dd>{copy.guide.ahead(reference.name)}</dd>
          {strategies.some((run) => run.evidence?.featured_ahead != null) ? <><dt>{copy.selectedAhead}</dt><dd>{copy.guide.selectedAhead(metric === "sharpe" ? copy.guide.inSharpe : copy.guide.inPoints)}</dd></> : null}
          <dt>{copy.guide.doubleTerm}</dt><dd>{copy.guide.double}</dd>
          <dt>{copy.cash}</dt><dd>{copy.guide.cash}</dd>
        </dl>
      </Details>
      <Years runs={strategies} />
    </>
  );
  return (
    <Periods.Provider value={periods}>
    <Page
      title={title}
      actions={value ? <ExportMenu build={(options) => reportDocument(value, undefined, options)} /> : undefined}
      subtitle={
        value ? (
          <span className="report-context">
            <span className="row wrap" style={{ gap: 8 }}>
              {value.state === "completed" ? null : <Status value={value.state} />}
              <span>{when(value.created)}</span>
              {value.setup?.data.end ? (
                <span className="faint" data-report-data-through={value.setup.data.search_capped ? "search_capped" : "full"}>
                  {value.setup.data.search_capped
                    ? copy.searchDataThrough(value.setup.data.effective_end ?? value.setup.data.end)
                    : <>{copy.dataThrough} <time dateTime={value.setup.data.end}>{value.setup.data.end}</time></>}
                </span>
              ) : null}
              <UsedIn projects={value.projects} names={names} />
              {value.setup?.data.simulated ? <span className="badge warn">{copy.simulated}</span> : null}
              {value.narrative_version && value.narrative_version > 1 ? <span className="faint">{copy.revised(value.narrative_version - 1)}</span> : null}
            </span>
            <span className="report-provenance">
              {value.conversation ? (
                <span className="report-source">
                  <span className="report-source-label">{common.pages.conversation}</span>
                  <a className="link-button" {...pageLink({ page: "conversation", params: { id: value.conversation! } })}>
                    {started?.title ?? copy.openSourceConversation}
                  </a>
                </span>
              ) : null}
              {value.round ? (
                <span className="report-source">
                  <span className="report-source-label">{common.pages.strategy}</span>
                  <a className="link-button" {...pageLink({ page: "strategy", params: { id: value.round!.strategy, view: "improvement" } })}>
                    {value.round.name}
                  </a>
                  <span className="faint">{copy.round(value.round.number)}</span>
                </span>
              ) : (
                (value.works_on ?? []).map((item) => (
                  <span key={item.strategy} className="report-source">
                    <span className="report-source-label">{copy.improves}</span>
                    <a className="link-button" {...pageLink({ page: "strategy", params: { id: item.strategy } })}>
                      {item.name}
                    </a>
                    {item.version ? copy.version(item.version) : ""}
                  </span>
                ))
              )}
            </span>
          </span>
        ) : undefined
      }
    >
      {report.error ? (() => {
        const classified = classifyReportLoadError(report.error);
        if (classified.kind === "dataset_missing") {
          return (
            <Card title={copy.loadErrors.datasetMissingTitle}>
              <div className="stack" data-report-error="dataset_missing" style={{ gap: 10 }}>
                <p style={{ margin: 0 }}>{copy.loadErrors.datasetMissingBody}</p>
                <p className="faint" style={{ margin: 0 }}>{copy.loadErrors.datasetMissingGuidance}</p>
                <div className="row wrap" style={{ gap: 8 }}>
                  <a className="button small" {...pageLink({ page: "data", params: {} })}>
                    <Icon name="database" size={14} /> {copy.loadErrors.openDataPage}
                  </a>
                  <button className="button secondary small" onClick={report.reload} disabled={report.loading}>
                    {copy.reload}
                  </button>
                </div>
                <Details title={copy.loadErrors.technicalDetails}>
                  <pre className="audit-text" style={{ margin: 0, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                    {[classified.code ? `code: ${classified.code}` : "", classified.status ? `status: ${classified.status}` : "", classified.rawMessage].filter(Boolean).join("\n")}
                  </pre>
                </Details>
              </div>
            </Card>
          );
        }
        if (classified.kind === "forbidden") {
          return (
            <Card title={copy.loadErrors.forbiddenTitle}>
              <div className="stack" data-report-error="forbidden" style={{ gap: 10 }}>
                <p style={{ margin: 0 }}>{copy.loadErrors.forbiddenBody}</p>
                <div className="row wrap" style={{ gap: 8 }}>
                  <a className="button secondary small" {...pageLink({ page: "home", params: {} })}>
                    {copy.loadErrors.backHome}
                  </a>
                  <button className="button quiet small" onClick={report.reload} disabled={report.loading}>
                    {copy.reload}
                  </button>
                </div>
                <Details title={copy.loadErrors.technicalDetails}>
                  <pre className="audit-text" style={{ margin: 0, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                    {[classified.code ? `code: ${classified.code}` : "", classified.status ? `status: ${classified.status}` : "", classified.rawMessage].filter(Boolean).join("\n")}
                  </pre>
                </Details>
              </div>
            </Card>
          );
        }
        if (classified.kind === "study_not_found") {
          return (
            <Card title={copy.loadErrors.studyNotFoundTitle}>
              <div className="stack" data-report-error="study_not_found" style={{ gap: 10 }}>
                <p style={{ margin: 0 }}>{copy.loadErrors.studyNotFoundBody}</p>
                <div className="row wrap" style={{ gap: 8 }}>
                  <a className="button small" {...pageLink({ page: "documents", params: { type: "artifacts" } })}>
                    <Icon name="book" size={14} /> {copy.loadErrors.openDocuments}
                  </a>
                  <a className="button secondary small" {...pageLink({ page: "home", params: {} })}>
                    {copy.loadErrors.backHome}
                  </a>
                  <button className="button quiet small" onClick={report.reload} disabled={report.loading}>
                    {copy.reload}
                  </button>
                </div>
                <Details title={copy.loadErrors.technicalDetails}>
                  <pre className="audit-text" style={{ margin: 0, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                    {[classified.code ? `code: ${classified.code}` : "", classified.status ? `status: ${classified.status}` : "", classified.rawMessage].filter(Boolean).join("\n")}
                  </pre>
                </Details>
              </div>
            </Card>
          );
        }
        return (
          <>
            <ErrorNote error={report.error} />
            <button className="button secondary small" onClick={report.reload} disabled={report.loading}>{copy.reload}</button>
          </>
        );
      })() : null}
      {!value && !report.error ? <SkeletonReport label={copy.reading} /> : null}
      {value ? <AskAbout title={title} target={{ page: "study", params: { id } }}><div className="report-document settled">
      <ReportNavigation sections={sections} />
      {value.thread && value.thread.versions.length > 1 ? (
        <div className="row wrap" style={{ gap: 10, marginBottom: 16 }}>
          <nav className="segmented" aria-label={copy.versionsLabel}>
            {value.thread.versions.map((version, index) => (
              <a key={version.study_id} aria-current={version.study_id === value.study_id ? "page" : undefined} className={version.study_id === value.study_id ? "active" : ""} {...pageLink({ page: "study", params: { id: version.study_id } })} title={version.verdict ?? version.title ?? ""}>
                v{index + 1}
              </a>
            ))}
          </nav>
          <span className="faint">
            {copy.versionOf(value.thread.position, value.thread.versions.length, value.thread.experiments_total)}
          </span>
          {value.thread.changes?.length ? (
            <div className="muted" style={{ flexBasis: "100%" }}>
              {copy.changedFrom(value.thread.position - 1)}{" "}
              {value.thread.changes
                .map((change) =>
                  change.what === "signals tested"
                    ? `${copy.signalsTested}${change.added?.length ? copy.added(change.added.join(joins.list)) : ""}${change.dropped?.length ? (change.added?.length ? copy.droppedAfter : copy.droppedOnly)(change.dropped.join(joins.list)) : ""}`
                    : copy.change(change.what, change.now, change.was),
                )
                .join(joins.list)}
              {copy.changedReason}
            </div>
          ) : value.thread.position > 1 ? (
            <div className="muted" style={{ flexBasis: "100%" }}>{copy.sameChanged(value.thread.position - 1)}</div>
          ) : null}
        </div>
      ) : null}
      {value ? (
        <>
          <Card id="report-conclusion" title={copy.sections.conclusion} actions={value.narrative.verdict ? <ReadAloud id={`report-${value.study_id}`} text={[value.narrative.verdict, ...(value.narrative.findings ?? []), ...(value.afterwards ? [copy.afterResearch(value.afterwards.verdict.better ? copy.betterByRules : copy.notBetterByRules, value.afterwards.verdict.reasons.join(". "))] : []), ...(holdoutText(value) ? [holdoutText(value)!] : []), ...(value.narrative.limitations ?? [])].join("\n\n")} /> : undefined}>
            {value.narrative.verdict ? <div className="verdict"><Markdown text={value.narrative.verdict} /></div> : <div className="muted">{value.state === "running" ? copy.running : copy.noReport}</div>}
            {featured?.metrics ? <KeyFigures report={value} run={featured} /> : null}
            {listed.length >= 2 && listed.every((run) => typeof run.metrics?.net_return === "number" && run.metrics.net_return < 0) ? (
              <div className="note warn" role="note" data-all-negative-candidates="true" style={{ marginTop: 10 }}>
                {copy.allCandidatesNegative(listed.length)}
              </div>
            ) : null}
            {/* The test after the report can overturn the search's conclusion, so it is read right after it. */}
            {value.afterwards ? <Afterwards afterwards={value.afterwards} /> : null}
            {holdoutText(value) ? (
              <div className="verdict-line plain" style={{ margin: "10px 0 4px" }}>
                <span className="dot" />
                <span>{holdoutText(value)}</span>
              </div>
            ) : null}
            {value.narrative.findings?.length ? (
              <details className="more">
              <summary>{copy.findings(value.narrative.findings.length)}</summary>
              <ul className="findings">
                {value.narrative.findings.map((item) => (
                  <li key={item}><Markdown text={item} /></li>
                ))}
              </ul>
              </details>
            ) : null}
          </Card>
          {value.setup ? (() => {
            const setupQuant = selectSetupQuantRun(value.runs, featured);
            return (
              <ReportSetup
                scope={value.study_id}
                referenceQualification={reference.qualification}
                setup={value.setup}
                datasetId={frozen?.dataset}
                taxModel={value.setup.costs.sell_tax_model ?? frozen?.protocol?.sell_tax}
                horizon={periods(value.setup.horizon)}
                objective={metric ? copy.objective(METRIC[metric] ?? metric, value.setup.objective.direction === "minimize" ? copy.lowerBetter : copy.higherBetter) : copy.portfolioObjective}
                riskModelSummary={setupQuant?.risk_model_summary}
                portfolioMethodSummary={setupQuant?.portfolio_method_summary}
              />
            );
          })() : null}
          {diagnosed?.diagnostics ? <SignalCard measured={diagnosed.diagnostics} tested={signals} shown={diagnosed.run_id} onShow={show} feedback={readingRun?.kind === "signal" ? readingFeedback : null} /> : null}
          {/* With several strategies the question is answered by comparing them, so the comparison is read first and one
              strategy's account in full comes last, as an appendix; with one strategy its account is the evidence. */}
          {strategies.some((run) => run.metrics) ? (
            several ? (
              <Card id="report-strategy" title={copy.comparedTitle}>
                {comparison}
              </Card>
            ) : (
              <Card id="report-strategy" title={copy.strategyTitle} actions={saveStrategy}>
                {account}
                <h3 className="section-title">{copy.candidates}</h3>
                {comparison}
              </Card>
            )
          ) : null}
          <OutOfSample report={value} chart={acceptanceCurve} onDone={report.reload} />
          {value.budget ? (
            <Card id="report-robustness" title={copy.searchBehind}>
              <div className="stack" style={{ gap: 6 }}>
                <div>
                  {copy.ranOf(value.budget.used, value.budget.experiments)}{ranKinds(value.budget) ?? copy.backtestsCompleted(strategies.length)}
                  {value.thread && value.thread.versions.length > 1 ? copy.acrossVersions(value.thread.experiments_total, value.thread.versions.length) : ""}{copy.ranEnd}
                  {value.trials?.total ? copy.trialsAllow(trialsText(value.trials)) : ""}
                  {strategies.length === 0
                    ? copy.noBacktest
                    : value.afterwards
                      ? copy.afterwardsMeasured
                      : !nominated
                      ? copy.notNominated
                      : strategies.length > 1
                        ? copy.pickBest
                        : copy.oneTested}
                </div>
                {value.selection ? (() => {
                  const sel = value.selection;
                  const mtStatus = sel.verdict?.status ?? null;
                  const mtTone = mtStatus === "measured_ok" ? "good" : mtStatus === "adverse" ? "bad" : "warn";
                  const rawCount = sel.effective_trials?.n_raw ?? sel.dsr?.trials_raw ?? sel.ledger_summary?.total_raw ?? null;
                  const effCount = sel.effective_trials?.n_eff ?? sel.dsr?.trials_effective ?? null;
                  const byStatus = sel.ledger_summary?.by_status;
                  const nonCompleted = byStatus ? (byStatus.failed + byStatus.cancelled + byStatus.abandoned + byStatus.below_threshold) : 0;
                  return (
                    <div className="stack" style={{ gap: 4 }} data-mt-status={mtStatus ?? "legacy"}>
                      <div className="row wrap" style={{ gap: 8, alignItems: "center" }}>
                        {mtStatus ? <span className={`badge ${mtTone}`}>{copy.selectionStatus[mtStatus]}</span> : null}
                        <span className="muted">
                          {copy.pbo(sel.pbo === null ? copy.notEstimable : probability(sel.pbo))}
                          {sel.dsr?.probability != null ? copy.dsr(probability(sel.dsr.probability)) : ""}
                          {rawCount != null && effCount != null
                            ? copy.selectionEffective(rawCount, effCount.toFixed(1))
                            : rawCount != null
                              ? copy.selectionRawOnly(rawCount)
                              : ""}
                          {sel.purge_bars != null ? copy.selectionPurge(sel.purge_bars, sel.embargo_bars ?? 0) : ""}
                          {nonCompleted > 0 ? copy.selectionNonCompleted(nonCompleted) : ""}
                          {copy.strategiesCompared(sel.cohort_size)}
                        </span>
                      </div>
                      {(() => {
                        const nEffAct = sel.n_eff_active ?? sel.dsr?.n_eff_active ?? null;
                        const dsrAct = sel.dsr_active ?? sel.dsr?.dsr_active ?? null;
                        return (nEffAct != null || dsrAct != null) ? (
                          <div className="faint" data-active-excess-selection="true">
                            {wave3.report.activeEffectiveTrials(
                              nEffAct != null ? nEffAct.toFixed(1) : "—",
                              dsrAct != null ? probability(dsrAct) : copy.notEstimable,
                            )}
                          </div>
                        ) : null;
                      })()}
                      {mtStatus === "adverse" ? <div className="draft-warning">{copy.selectionAdverseNote}</div> : null}
                      {mtStatus === "uncomputable" ? <div className="draft-warning">{copy.selectionUncomputableNote}</div> : null}
                    </div>
                  );
                })() : null}
                {value.holdout_budget ? (
                  <div className={`faint${value.holdout_budget.search_contaminated || value.holdout_budget.exhausted ? " negative" : ""}`} data-holdout-budget="true">
                    {wave3.report.holdoutBudgetLine(
                      value.holdout_budget.m_holdout,
                      value.holdout_budget.m_max,
                      Boolean(value.holdout_budget.search_contaminated),
                    )}
                  </div>
                ) : null}
                {(() => {
                  const items = value.stage_d_warning_items?.length
                    ? value.stage_d_warning_items.map((it) => wave3.report.formatStudyWarning(it))
                    : (value.stage_d_warnings ?? []).map((w) => wave3.report.formatStudyWarning(w));
                  return items.length ? (
                    <div className="note warn" role="note" data-stage-d-warnings="true">
                      {items.join(" · ")}
                    </div>
                  ) : null;
                })()}
                {value.selection?.walk_forward?.status === "measured" ? <WalkForwardLine result={value.selection.walk_forward} /> : null}
              </div>
            </Card>
          ) : null}
          {value.narrative.limitations?.length || value.narrative.next_steps?.length ? (
            <Card id="report-limitations" title={copy.limitationsTitle}>
              {value.narrative.limitations?.length ? (
                <ul className="findings muted">
                  {value.narrative.limitations.map((item) => (
                    <li key={item}><Markdown text={item} /></li>
                  ))}
                </ul>
              ) : null}
              {value.narrative.next_steps?.length ? (
                <>
                  <div className="faint" style={{ marginTop: 8 }}>{copy.nextSteps}</div>
                  <ul className="findings">
                    {value.narrative.next_steps.map((item) => (
                      <li key={item}><Markdown text={item} /></li>
                    ))}
                  </ul>
                </>
              ) : null}
            </Card>
          ) : null}
          {several && featured ? (
            <Card
              ref={detailRef}
              title={
                featured.nominated
                  ? copy.detailTitle(copy.theSelected)
                  : isUnpromotedSpotlight(value, featured)
                    ? copy.detailTitleUnpromoted(featured.candidate?.name ?? copy.theStrategy)
                    : copy.detailTitle(featured.candidate?.name ?? copy.theStrategy)
              }
              actions={saveStrategy}
            >
              <div className="muted" style={{ marginBottom: 8 }}>
                {copy.pickAnother}
                {nominated && !featured.nominated ? (
                  <>
                    {" "}
                    <a href="#" onClick={(event) => (event.preventDefault(), show(nominated.run_id))}>
                      {copy.backToSelected}
                    </a>
                  </>
                ) : null}
              </div>
              {account}
            </Card>
          ) : null}
          <ReportAudit audit={value.audit} />
        </>
      ) : null}
      </div></AskAbout> : null}
    </Page>
    </Periods.Provider>
  );
}

/** The strategy beyond its headline: risk and return, against the benchmark, by month, over time, and how it traded. */
// A session is classed by the benchmark before it, so the labels say "after": the session itself may go either way.
const REGIME: Record<string, string> = copy.regimes;
export const marketConditionLabel = (name: string) => REGIME[name] ?? name;
export const attributionLabel = (key: string) => key === "total" ? copy.attributionTotal : PART.find(([name]) => name === key)?.[1] ?? localizeFactorName(key);

/** Returns by market condition: trend and volatility are read from the benchmark's previous sessions, so the class of
 * a session never uses that session itself. */
function Regimes({ rows, window }: { rows: Regime[]; window: number }) {
  return (
    <>
      <h3 className="section-title">{copy.regimeTable.title}</h3>
      <TableViewport label={copy.regimeTable.label}>
      <table className="table numeric">
        <thead>
          <tr>
            <th>{copy.regimeTable.condition}</th>
            <th>{copy.regimeTable.sessions}</th>
            <th>{copy.strategy}</th>
            <th>{copy.regimeTable.benchmark}</th>
            <th>{copy.regimeTable.beat}</th>
            <th>{copy.sharpe}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={`${row.dimension}-${row.regime}`}>
              <td>{marketConditionLabel(row.regime)}</td>
              <td>{row.sessions}</td>
              <td className={row.net_return >= 0 ? "" : "negative"}>{signed(row.net_return)}</td>
              <td>{signed(row.benchmark_return)}</td>
              <td>{percent(row.beat_benchmark_fraction, 0)}</td>
              <td>{number(row.annual_sharpe, 2)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      </TableViewport>
      <p className="muted" style={{ margin: "8px 0 0" }}>
        {copy.regimeTable.note(window)}
      </p>
    </>
  );
}

/** Walk-forward selection in one sentence: what re-choosing the best strategy before each period earned afterwards. */
function WalkForwardLine({ result }: { result: WalkForward }) {
  const returns = result.compound_return;
  const rank = result.mean_test_rank_percentile;
  return (
    <div className="muted">
      {copy.walkForward.start(String(result.folds ?? ""))}
      {returns
        ? `${copy.walkForward.earned(signed(returns.selected), String(result.observations ?? ""), signed(returns.equal_weight_trials))}${returns.hindsight_best != null ? copy.walkForward.hindsight(signed(returns.hindsight_best)) : ""}`
        : copy.walkForward.scored(number(result.score?.selected, 3), number(result.score?.equal_weight_trials, 3))}
      {rank != null ? (rank >= 0.5 ? copy.walkForward.above : copy.walkForward.below)(percent(rank, 0)) : ""}
      {result.switches ? copy.walkForward.switches(result.switches) : ""}{joins.end}
    </div>
  );
}

/** The same stored profile and formatting on the page and in exported reports. */
export function profileReading(performance: Performance, settings: PerformanceSettings | undefined, periods: (count: number) => string): {
  description: string;
  risk: [string, string][];
  drawdowns: [string, string][];
  relativeTitle: string;
  relativeDefinition: string;
  relative: [string, string][];
  exposure: [string, string][];
} {
  const { risk, relative, trades } = performance;
  const words = copy.profile;
  const average = (values: number[]) => (values.length ? values.reduce((sum, item) => sum + item, 0) / values.length : null);
  const confidence = settings?.tail_confidence;
  const tail = typeof confidence === "number" && Number.isFinite(confidence) && confidence > 0 && confidence < 1
    ? words.tail(percent(confidence, Number.isInteger(confidence * 100) ? 0 : 2)) : "";
  return {
    description: [
      settings?.annualization != null && Number.isFinite(settings.annualization) ? words.annualized(number(settings.annualization, 0)) : words.annualizationMissing,
      settings?.risk_free_annual != null ? words.riskFree(percent(settings.risk_free_annual)) : words.riskFreeMissing,
      settings?.minimum_return_annual != null ? words.target(percent(settings.minimum_return_annual)) : words.targetMissing,
      ...(!tail ? [words.tailMissing] : []),
    ].join(" · ") + joins.end,
    risk: [
      [words.annualReturn, percent(risk.annual_return)],
      [words.annualVolatility, percent(risk.annual_volatility)],
      [copy.sharpe, number(risk.sharpe, 2)],
      [words.sortino, number(risk.sortino, 2)],
      [words.calmar, number(risk.calmar, 2)],
      [words.downsideVolatility, percent(risk.downside_volatility)],
      [words.dailyVar(tail), percent(risk.tail_var_return)],
      [words.dailyCvar(tail), percent(risk.tail_cvar_return)],
      [words.bestDay, percent(risk.best_day)],
      [words.worstDay, percent(risk.worst_day)],
      [words.upDays, percent(risk.positive_day_fraction, 0)],
      [words.skewKurtosis, `${number(risk.skewness, 2)} · ${number(risk.excess_kurtosis, 2)}`],
      [words.omega, number(risk.omega, 2)],
    ],
    drawdowns: [
      [words.episodes, number(performance.drawdowns.episodes, 0)],
      [words.longestUnderwater, performance.drawdowns.longest_underwater_bars != null ? periods(performance.drawdowns.longest_underwater_bars) : "—"],
      [words.unrecovered, number(performance.drawdowns.unrecovered_episodes, 0)],
    ],
    relativeTitle: referenceReading(relative.status).label,
    relativeDefinition: [TERMS.relative_return, referenceReading(relative.status).qualification].filter(Boolean).join(" "),
    relative: [
      [words.referenceReturn, percent(relative.benchmark_return as number | null)],
      [copy.relativeReturn, signed(relative.relative_wealth_return as number | null)],
      [words.trackingError, percent(relative.annual_tracking_error as number | null)],
      [words.informationRatio, number(relative.information_ratio as number | null, 2)],
      [words.alpha, percent(relative.annual_alpha as number | null)],
      [words.beta, number(relative.beta as number | null, 2)],
      [words.upCapture, percent(relative.up_capture as number | null, 0)],
      [words.downCapture, percent(relative.down_capture as number | null, 0)],
    ],
    exposure: [
      [words.averagePositions, number(average(performance.exposure.map((row) => row.positions)), 1)],
      [words.effectivePositions, number(average(performance.exposure.map((row) => row.effective_positions)), 1)],
      [words.averageCash, percent(average(performance.exposure.map((row) => row.cash)), 0)],
      [words.largestPosition, performance.exposure.length ? percent(Math.max(...performance.exposure.map((row) => row.largest_weight)), 0) : "—"],
      [words.closedTrades, number(trades.closed_trades, 0)],
      [words.openTrades, number(trades.open_trades, 0)],
      [words.winRate, percent(trades.win_rate, 0)],
      [words.payoff, number(trades.payoff_ratio, 2)],
      [words.averageHolding, holdingPeriod(trades.average_holding_bars, periods)],
      ...(performance.checks ? [
        [words.reconciliation, performance.checks.reconciliation ? words.reconciled : common.states.failed],
        [words.constraints, constraintsText(performance.checks)],
      ] as [string, string][] : []),
    ],
  };
}

function Profile({ performance, settings }: { performance: Performance; settings?: PerformanceSettings }) {
  const periods = useContext(Periods);
  const appearance = useAppearance();
  const reading = useMemo(() => profileReading(performance, settings, periods), [performance, settings, periods]);
  const charts = useMemo(() => profileCharts(performance), [performance]);
  const rolling = useMemo(() => charts.rolling?.(), [charts, appearance]);
  const cash = useMemo(() => charts.cash?.(), [charts, appearance]);
  const turnover = useMemo(() => charts.turnover?.(), [charts, appearance]);
  return (
    <>
      <h3 className="section-title">{copy.profile.riskReturn}</h3>
      <p className="faint">{reading.description}</p>
      <Facts items={reading.risk} />
      <h3 className="section-title">{copy.profile.drawdownRecovery}</h3>
      <Facts items={reading.drawdowns} />
      <h3 className="section-title">{reading.relativeTitle}</h3>
      <div className="faint">{reading.relativeDefinition}</div>
      <Facts items={reading.relative} />
      {performance.regimes?.length ? <Regimes rows={performance.regimes} window={performance.regime_window ?? 20} /> : null}
      {performance.attribution ? <Sources attribution={performance.attribution} /> : null}
      {performance.months.length ? (
        <>
          <h3 className="section-title">{copy.profile.byMonth}</h3>
          <TableViewport label={copy.profile.monthly}>
          <table className="table numeric">
            <thead>
              <tr>
                <th>{copy.profile.month}</th>
                <th>{copy.netReturn}</th>
                <th>{copy.costs}</th>
              </tr>
            </thead>
            <tbody>
              {performance.months.map((row) => (
                <tr key={row.period}>
                  <td>{row.period}</td>
                  <td className={row.net_return >= 0 ? "" : "negative"}>{signed(row.net_return)}</td>
                  <td>{money(row.execution_cost)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          </TableViewport>
        </>
      ) : null}
      {rolling ? (
        <Figure {...FIGURE.rolling(performance)}>
          <Chart option={rolling} height={160} label={copy.profile.rollingLabel(rollingWindowLabel(performance.rolling.window))} />
        </Figure>
      ) : null}
      <h3 className="section-title">{copy.profile.exposureTrading}</h3>
      <Facts items={reading.exposure} />
      {cash ? <Figure {...FIGURE.cash(performance)}><Chart option={cash} height={140} label={copy.profile.cashOverTime} /></Figure> : null}
      {turnover ? <Figure {...FIGURE.turnover(performance)}><Chart option={turnover} height={140} label={copy.turnoverPerBar} /></Figure> : null}
    </>
  );
}

/** Where the return came from, adding up to the net return; the style tilts and industry bets behind it. */
function Sources({ attribution }: { attribution: Attribution }) {
  const parts = PART.filter(([key]) => key in attribution.attribution);
  return (
    <>
      <h3 className="section-title">{copy.sources.title}</h3>
      <TableViewport label={copy.sources.label}>
      <table className="table numeric">
        <tbody>
          {parts.map(([key, label]) => (
            <tr key={key}>
              <td>{label}</td>
              <td className={attribution.attribution[key]! >= 0 ? "" : "negative"}>{signed(attribution.attribution[key])}</td>
            </tr>
          ))}
          <tr>
            <td>
              <strong>{copy.attributionTotal}</strong>
            </td>
            <td>
              <strong>{signed(attribution.attribution.total)}</strong>
            </td>
          </tr>
        </tbody>
      </table>
      </TableViewport>
      <div className="faint" style={{ marginTop: 4 }}>{localizeAttributionMethod(attribution.method)}</div>
      {pitOmissionDisclosure(attribution.omitted_styles) ? (
        <div className="note warn" role="note" data-attribution-pit-disclosure="true" style={{ marginTop: 8 }}>
          {pitOmissionDisclosure(attribution.omitted_styles)}
        </div>
      ) : null}
      <h3 className="section-title">{copy.sources.styleExposure}</h3>
      <Facts items={attribution.styles.map((name) => [localizeFactorName(name), number(attribution.exposure.average[name], 2)] as [string, string])} />
      {attribution.exposure.series && attribution.exposure.series.length >= 2 ? (() => {
        const seriesRows = attribution.exposure.series;
        const c = roles();
        const palette = [c.series1, c.series2, c.positive, c.muted, c.negative];
        const option: EChartsOption = {
          ...base(),
          legend: { type: "scroll", top: 0, left: 48, right: 20, textStyle: { color: c.muted } },
          grid: { left: 48, right: 20, top: 34, bottom: 32 },
          xAxis: { ...(base().xAxis as object), data: seriesRows.map((row) => String(row.date)) },
          yAxis: { ...(base().yAxis as object), axisLabel: { color: c.muted, formatter: (v: number) => number(v, 2) } },
          series: attribution.styles.map((style, idx) => ({
            name: localizeFactorName(style),
            type: "line",
            showSymbol: false,
            lineStyle: { width: 1.8, color: palette[idx % palette.length] },
            itemStyle: { color: palette[idx % palette.length] },
            data: seriesRows.map((row) => (typeof row[style] === "number" ? (row[style] as number) : null)),
          })),
        };
        return (
          <div style={{ marginTop: 10 }} data-style-exposure-series="true">
            <Chart option={option} height={210} label={copy.sources.styleExposure} />
          </div>
        );
      })() : null}
      {attribution.industries?.length ? (
        <>
          <h3 className="section-title">{copy.sources.industryTilts}</h3>
          <TableViewport label={copy.sources.industryTilts}>
          <table className="table numeric">
            <thead>
              <tr>
                <th>{copy.sources.industry}</th>
                <th>{copy.sources.portfolio}</th>
                <th>{copy.sources.universe}</th>
                <th>{copy.sources.active}</th>
              </tr>
            </thead>
            <tbody>
              {attribution.industries.map((row) => (
                <tr key={row.industry}>
                  <td>{row.industry}</td>
                  <td>{percent(row.portfolio, 1)}</td>
                  <td>{percent(row.benchmark, 1)}</td>
                  <td>{signed(row.active)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          </TableViewport>
        </>
      ) : null}
    </>
  );
}

/** Keep the tested strategy: it becomes a candidate that an independent review and the user's adoption put in use. */
const SAVED: Record<string, string> = copy.saved;

function SaveStrategy({ studyId, runId, saved, onSaved }: { studyId: string; runId?: string; saved: NonNullable<Report["strategies"]>; onSaved(): void }) {
  const [state, setState] = useState<"idle" | "saving">("idle");
  const [error, setError] = useState<unknown>();
  const save = async () => {
    setState("saving");
    setError(undefined);
    try {
      await capability("strategy.save", { study_id: studyId, ...(runId ? { run_id: runId } : {}) });
      onSaved();
    } catch (failure) {
      setError(failure);
    } finally {
      setState("idle");
    }
  };
  // What came of this study already: adopted strategies open their strategy page; waiting proposals deep-link to their
  // pending proposal card on Strategies with a back-link to this study report (RAQS-U14).
  const latest = saved.filter((item) => item.state !== "replaced").at(-1) ?? saved.at(-1);
  if (latest) {
    const dest = savedStrategyTarget(studyId, latest);
    return (
      <a
        className="button quiet small"
        {...pageLink(dest.target, false, dest.fragment)}
        title={latest.state === "adopted" ? copy.openNamed(latest.name) : copy.openPendingProposal(latest.name)}
      >
        {SAVED[latest.state] ?? copy.savedFallback} <Icon name="open" size={13} />
      </a>
    );
  }
  return (
    <span className="row">
      <ErrorNote error={error} />
      <button className="button secondary small" onClick={save} disabled={state === "saving"}>
        {state === "saving" ? common.actions.saving : copy.saveAsStrategy}
      </button>
    </span>
  );
}

/** Does the signal predict returns: rank correlation with the forward return, its uncertainty, how it decays with the
 * horizon, returns by group, and how stable the signal is. */
function SignalCard({ measured, tested, shown, onShow, feedback }: { measured: Diagnostics; tested: Run[]; shown: string; onShow(runId: string): void; feedback?: ReactNode }) {
  const appearance = useAppearance();
  const [guideOpen, setGuideOpen] = useViewState(`signal:${shown}:reading-guide`, () => false);
  const top = measured.groups.at(-1)?.mean_forward_return;
  const bottom = measured.groups[0]?.mean_forward_return;
  const spread = top != null && bottom != null ? top - bottom : null;
  const words = copy.signalCard;
  const interval = measured.ic_confidence_lower != null && measured.ic_confidence_upper != null ? joins.range(number(measured.ic_confidence_lower, 3), number(measured.ic_confidence_upper, 3)) : "—";
  const periods = useContext(Periods);
  const pValue = measured.ic_p_value == null ? undefined : measured.ic_p_value < 0.001 ? words.pTiny : words.pValue(number(measured.ic_p_value, 3));
  const intervalStatus = measured.ic_confidence_lower != null && measured.ic_confidence_upper != null ? measured.ic_confidence_lower > 0 || measured.ic_confidence_upper < 0 ? words.excludesZero : words.includesZero : undefined;
  const groupChart = useMemo(() => (measured.groups.length ? groups(measured, periods) : undefined), [measured, periods, appearance]);
  const icChart = useMemo(() => icOverTime(measured), [measured, appearance]);
  return (
    <Card id="report-signals" title={tested.length > 1 ? words.titleNamed(tested.find((item) => item.run_id === shown)?.candidate?.name ?? "", periods(measured.horizon)) : words.title(periods(measured.horizon))}>
      {tested.length === 1 && tested[0]!.candidate ? <Formula candidate={tested[0]!.candidate} /> : null}
      <div className="metrics">
        <Metric label="IC" term="ic" value={number(measured.ic, 3)} />
        <Metric label="Rank IC" term="rank_ic" value={number(measured.rank_ic, 3)} />
        <Metric label="ICIR" term="icir" value={number(measured.icir, 2)} />
        <Metric label={words.tStat} term="t_stat" value={number(measured.ic_t_statistic, 2)} />
        <Metric label={words.interval95} term="ic_interval" value={interval} />
      </div>
      <p className="muted" style={{ margin: "4px 0 12px" }}>
        {words.observed(periods(measured.horizon), String(measured.ic_days ?? "—"), measured.label_pairs?.toLocaleString(localeTag) ?? "—")}
      </p>
      <p className="muted">{pValue} {intervalStatus}{measured.horizons.length > 1 || tested.length > 1 ? words.multipleTesting : ""}</p>
      <Details title={words.guide} open={guideOpen} onOpenChange={setGuideOpen}>
        <dl className="facts report-figure-guide">
          <dt>IC</dt><dd>{TERMS.ic}{words.icHorizon(periods(measured.horizon))}</dd>
          <dt>Rank IC</dt><dd>{TERMS.rank_ic}</dd>
          <dt>ICIR</dt><dd>{TERMS.icir}</dd>
          <dt>{words.uncertainty}</dt><dd>{words.uncertaintyText}</dd>
        </dl>
      </Details>
      {icChart ? (
        <Figure {...FIGURE.ic(measured, periods)}>
          <Chart option={icChart} height={150} label={copy.icOverTime} />
        </Figure>
      ) : null}
      {measured.horizons.length > 1 ? (
        <TableViewport label={words.horizons}>
        <table className="table" style={{ margin: "4px 0 12px" }}>
          <thead>
            <tr>
              <th>{words.horizon}</th>
              <th className="num"><Term name="ic">IC</Term></th>
              <th className="num"><Term name="rank_ic">Rank IC</Term></th>
              <th className="num"><Term name="t_stat">{words.tStat}</Term></th>
              <th className="num"><Term name="ic_interval">{words.interval95}</Term></th>
            </tr>
          </thead>
          <tbody>
            {measured.horizons.map((row) => (
              <tr key={row.horizon}>
                <td>{words.next(periods(row.horizon))}</td>
                <td className="num">{number(row.ic, 3)}</td>
                <td className="num">{number(row.rank_ic, 3)}</td>
                <td className="num">{number(row.ic_t_statistic, 2)}</td>
                <td className="num">{row.ic_confidence_lower != null && row.ic_confidence_upper != null ? joins.range(number(row.ic_confidence_lower, 3), number(row.ic_confidence_upper, 3)) : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
        </TableViewport>
      ) : null}
      {groupChart ? (
        <Figure {...FIGURE.groups(measured, periods)}>
          <Chart option={groupChart} height={200} label={words.groupChart} />
        </Figure>
      ) : null}
      <Facts
        items={[
          [words.spread, spread != null ? words.beforeCosts(signed(spread, Math.abs(spread) < 0.001 ? 3 : 2)) : "—"],
          [words.spreadPositive, percent(measured.spread?.positive_fraction, 0)],
          [words.rankAutocorrelation, number(measured.stability?.rank_autocorrelation, 2)],
          [words.topTurnover, percent(measured.stability?.top_group_turnover, 0)],
          [words.coverage, percent(measured.coverage, 0)],
        ]}
      />
      <p className="muted" style={{ margin: "4px 0 12px" }}>
        {words.note}
      </p>
      {tested.length > 1 ? (
        <>
          <h3 className="section-title">{words.tested}</h3>
          {feedback}
          <TableViewport label={words.tested}>
          <table className="table">
            <thead>
              <tr>
                <th>{copy.signal}</th>
                <th>{words.formula}</th>
                <th>{words.factors}</th>
                <th className="num">IC</th>
                <th className="num">Rank IC</th>
                <th className="num">ICIR</th>
                <th className="num">{words.tStat}</th>
              </tr>
            </thead>
            <tbody>
              {tested.map((item) => (
                <tr key={item.run_id} className={item.run_id === shown ? "clickable selected" : "clickable"} onClick={() => onShow(item.run_id)}>
                  <td className="wrap"><button className="link-button report-candidate-button" aria-label={words.view(item.candidate?.name ?? copy.signal)} aria-pressed={item.run_id === shown} onClick={(event) => { event.stopPropagation(); onShow(item.run_id); }}>{item.candidate?.name ?? copy.signal}</button></td>
                  <td className="wrap">{item.candidate ? <Formula candidate={item.candidate} /> : "—"}</td>
                  <td className="wrap">{item.factors?.length ? item.factors.map((factor) => <a key={factor.id} className="link-button" title={words.openFactor} {...pageLink({ page: "factor", params: { id: factor.id } })}>{factor.name}</a>) : "—"}</td>
                  <td className="num">{number(item.diagnostics?.ic, 3)}</td>
                  <td className="num">{number(item.diagnostics?.rank_ic, 3)}</td>
                  <td className="num">{number(item.diagnostics?.icir, 2)}</td>
                  <td className="num">{number(item.diagnostics?.ic_t_statistic, 2)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          </TableViewport>
        </>
      ) : null}
    </Card>
  );
}

type TradePage = {
  value: { trade_id: string; instrument: string; entry_date: string; exit_date: string | null; status: string; exit_type?: string; exit_reason?: string; bought_quantity: number; average_entry_price: number; average_exit_price: number | null; fees: number; net_pnl: number; traded_quantity?: number; traded_entry_price?: number | null; traded_exit_price?: number | null }[];
  returned_items: number;
  offset: number;
  total: number;
  next_offset: number | null;
  as_traded?: boolean;
};

/** Interactive 1.5x / 2x cost-stress, +1 bar delay, and capacity-curve runner (GAP-Q-02). */
function StressTestPanel({ studyId, runId, artifactId }: { studyId: string; runId: string; artifactId?: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [stress, setStress] = useState<StressResult | null>(null);
  const runStress = async () => {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const res = await request<StressResult>("POST", "/api/backtests/stress", {
        study_id: studyId,
        run_id: runId,
        ...(artifactId ? { artifact_id: artifactId } : {}),
        multipliers: [1.0, 1.5, 2.0],
        delay_bars: [0, 1],
        capacity_scales: [1, 2, 5],
      });
      setStress(res);
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="stack" style={{ gap: 6, marginTop: 10 }} data-stress-panel="true">
      <div className="row between wrap" style={{ gap: 8 }}>
        <span className="faint" style={{ fontSize: "0.78125rem" }}>
          {wave3.report.stressTitle}
        </span>
        <button type="button" className="button secondary small" disabled={busy} onClick={() => void runStress()}>
          {busy ? <><Spinner /> {wave3.report.runningStress}</> : wave3.report.runStress}
        </button>
      </div>
      <ErrorNote error={error} />
      {stress?.scenarios?.length ? (
        <TableViewport label={wave3.report.stressTableLabel}>
          <table className="table numeric">
            <thead>
              <tr>
                <th>{wave3.report.scenario}</th>
                <th>{wave3.report.netReturn}</th>
                <th>{wave3.report.sharpe}</th>
                <th>{wave3.report.maxDrawdown}</th>
              </tr>
            </thead>
            <tbody>
              {stress.scenarios.map((row, idx) => (
                <tr key={row.label ?? idx}>
                  <td>
                    {row.label && !/^[0-9.]+x_cost_delay_\d+$/i.test(row.label)
                      ? row.label
                      : wave3.report.scenarioFallback(row.cost_multiplier ?? row.multiplier ?? 1, row.execution_delay_bars ?? row.delay_bars ?? 0)}
                  </td>
                  <td className={typeof row.net_return === "number" && row.net_return < 0 ? "negative" : ""}>{percent(row.net_return)}</td>
                  <td>{number(row.sharpe, 2)}</td>
                  <td>{percent(row.max_drawdown)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableViewport>
      ) : null}
      {stress?.capacity_curve?.length ? (
        <TableViewport label={wave3.report.capacityTableLabel}>
          <table className="table numeric" data-capacity-curve-table="true">
            <thead>
              <tr>
                <th>{wave3.report.scaleCol}</th>
                <th>{wave3.report.initialCashCol}</th>
                <th>{wave3.report.netReturn}</th>
                <th>{wave3.report.sharpe}</th>
                <th>{wave3.report.maxDrawdown}</th>
                <th>{wave3.report.reconciledCol}</th>
              </tr>
            </thead>
            <tbody>
              {stress.capacity_curve.map((row, idx) => (
                <tr key={row.run_id ?? idx}>
                  <td>{row.capital_multiplier != null ? `${row.capital_multiplier}×` : "—"}</td>
                  <td>{money(row.initial_cash, 0)}</td>
                  <td className={typeof row.net_return === "number" && row.net_return < 0 ? "negative" : ""}>{percent(row.net_return)}</td>
                  <td>{number(row.sharpe, 2)}</td>
                  <td>{percent(row.max_drawdown)}</td>
                  <td>{row.numeric_checks_passed === false ? wave3.report.reconStatusMismatch : wave3.report.reconStatusVerified}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableViewport>
      ) : null}
    </div>
  );
}

/** Every round trip of the strategy shown, paged: entries and exits, quantities, fees and net profit. */
function Ledger({ artifact, dataset, runId }: { artifact: string; dataset?: string; runId?: string }) {
  const words = copy.ledger;
  const [status, setStatus] = useState<"all" | "closed" | "open">("all");
  const [offsets, setOffsets] = useState([0]);
  const offset = offsets.at(-1)!;
  const page = useLoad(
    call<TradePage>("result.view", { artifact_id: artifact, section: "records", query: { section: "trades", offset, limit: 25, ...(status === "all" ? {} : { status }) } }),
    [artifact, status, offset],
  );
  return (
    <>
      <div className="row between" style={{ marginTop: 20 }}>
        <h3 className="section-title" style={{ margin: 0 }}>{words.trades}</h3>
        <Segmented
          label={words.status}
          value={status}
          options={[
            { value: "all", label: words.all },
            { value: "closed", label: words.closed },
            { value: "open", label: words.open },
          ]}
          onChange={(next) => (setStatus(next), setOffsets([0]))}
        />
      </div>
      <ErrorNote error={page.error} />
      {page.loading ? <div className="faint" role="status">{page.value ? words.updating : words.loading}</div> : null}
      <TableViewport label={words.trades}>
      <table className="table">
        <thead>
          <tr>
            <th>{words.stock}</th>
            <th>{words.entry}</th>
            <th>{words.exit}</th>
            <th className="num">{words.sharesBought}</th>
            <th className="num">{words.averagePrice}</th>
            <th className="num">{words.fees}</th>
            <th className="num">{words.netPnl}</th>
          </tr>
        </thead>
        <tbody>
          {(page.value?.value ?? []).map((trade) => (
            <tr key={trade.trade_id} data-trade-id={trade.trade_id}>
              <td>
                {dataset ? (
                  <a className="link-button" {...pageLink({ page: "market", params: { dataset, symbol: trade.instrument, ...(runId ? { run: runId } : {}) } })}>
                    {trade.instrument}
                  </a>
                ) : (
                  trade.instrument
                )}
              </td>
              <td>{trade.entry_date}</td>
              <td>
                {trade.status === "open" ? (
                  <span className="badge">{words.holding}</span>
                ) : (
                  <>
                    {trade.exit_date}
                    {(trade.exit_type === "delisting_settlement" || trade.exit_reason === "delisting_settlement") ? (
                      <span className="badge warn" style={{ marginLeft: 6 }} data-delisting-badge="true">{wave3.report.delistingExitBadge}</span>
                    ) : null}
                  </>
                )}
              </td>
              <td className="num">{(trade.traded_quantity ?? trade.bought_quantity).toLocaleString(localeTag, { maximumFractionDigits: page.value?.as_traded ? 0 : 2 })}</td>
              <td className="num">
                {number(trade.traded_entry_price ?? trade.average_entry_price, 2)} / {(trade.traded_exit_price ?? trade.average_exit_price) ? number(trade.traded_exit_price ?? trade.average_exit_price, 2) : "—"}
              </td>
              <td className="num" title={words.unrounded(String(trade.fees))}>{money(trade.fees, 2)}</td>
              <td className={trade.net_pnl >= 0 ? "num" : "num negative"} title={words.unrounded(String(trade.net_pnl))}>{money(trade.net_pnl, 2)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      </TableViewport>
      <div className="row between wrap" style={{ marginTop: 8 }}>
        <span className="faint">
          {page.value ? (page.value.total ? words.pageRange(page.value.offset + 1, page.value.offset + page.value.returned_items, page.value.total) : words.none) : page.loading ? words.loadingShort : ""}
          {page.value?.as_traded ? words.asTraded : ""}
          {page.value ? words.rounded : ""}
        </span>
        <div className="row">
          <button className="button secondary small" disabled={page.loading || offsets.length === 1} onClick={() => setOffsets((previous) => previous.slice(0, -1))}>
            {words.previous}
          </button>
          <button className="button secondary small" disabled={page.loading || page.value?.next_offset == null} onClick={() => { const next = page.value?.next_offset; if (next != null && next > offset) setOffsets((previous) => [...previous, next]); }}>
            {words.next}
          </button>
        </div>
      </div>
    </>
  );
}

/** The out-of-sample check: the chosen candidate replayed once on data the study never saw. */
/** Where the earlier trials a selection counts come from, as a reader reads it. */
function trialsText(trials: NonNullable<Report["trials"]>): string {
  const parts = [
    trials.thread ? copy.trials.thread(trials.thread) : "",
    trials.project ? copy.trials.project(trials.project) : "",
    trials.lineage ? copy.trials.lineage(trials.lineage) : "",
    trials.factors ? copy.trials.factors(trials.factors) : "",
  ].filter(Boolean);
  return copy.trials.total(trials.total, parts.join(joins.comma));
}

/** What a study's experiments were, by kind, with the ones that did not finish: ": 7 strategy backtests and 3 signal
 * measurements". None when its runs do not account for every experiment it used (an older study). */
function ranKinds(budget: NonNullable<Report["budget"]>): string | undefined {
  const runs = budget.runs ?? [];
  if (!runs.length || runs.reduce((sum, run) => sum + run.count, 0) !== budget.used) return undefined;
  const kinds = [...new Set(runs.map((run) => run.purpose))].map((purpose) => {
    const of = runs.filter((run) => run.purpose === purpose);
    const total = of.reduce((sum, run) => sum + run.count, 0);
    const failed = of.filter((run) => run.status === "failed").reduce((sum, run) => sum + run.count, 0);
    const running = of.filter((run) => run.status === "running").reduce((sum, run) => sum + run.count, 0);
    const counted = Object.hasOwn(copy.runKinds, purpose) ? copy.runKinds[purpose]!(total) : copy.otherRuns(total, purpose);
    const ended = [failed ? copy.failedRuns(failed) : "", running ? copy.stillRunning(running) : ""].filter(Boolean).join(joins.comma);
    return `${counted}${ended ? joins.parenthetical(ended) : ""}`;
  });
  return copy.kindsLead(kinds.length > 1 ? joins.and(kinds.slice(0, -1).join(joins.comma), kinds.at(-1)!) : kinds[0]!);
}

/** Earlier looks at the same holdout data: they make this check less independent, so the report says so in one sentence,
 * with the looks themselves folded beneath it. */
/** Earlier looks grouped by the study that took them, most recent first: one line per study, not per look. */
function byStudy(looks: NonNullable<Report["holdout_history"]>) {
  const groups = new Map<string, { study: string; title: string | null | undefined; looks: number; last: number }>();
  for (const look of looks) {
    const group = groups.get(look.study_id) ?? { study: look.study_id, title: look.title, looks: 0, last: 0 };
    group.looks += 1;
    group.last = Math.max(group.last, look.evaluated);
    groups.set(look.study_id, group);
  }
  return [...groups.values()].sort((a, b) => b.last - a.last);
}

function HoldoutHistory({ report }: { report: Report }) {
  const earlier = [...(report.holdout_history ?? [])].sort((a, b) => a.evaluated - b.evaluated);
  if (!earlier.length) return null;
  const studies = new Set(earlier.map((look) => look.study_id)).size;
  const words = copy.history;
  const span = earlier.length === 1 ? words.on(when(earlier[0]!.evaluated, true)) : words.from(when(earlier[0]!.evaluated, true), when(earlier.at(-1)!.evaluated, true));
  return (
    <div className="note warn" style={{ marginTop: 12 }}>
      {words.looked(studies === 1 ? words.oneStudy : words.studies(studies), span)}
      <details className="more">
        <summary>{earlier.length === 1 ? words.earlierOne : words.earlierMany}</summary>
        <ul className="steps">
          {byStudy(earlier).map(({ study, title, looks, last }) => (
            <li key={study}>
              <a className="link-button" {...pageLink({ page: "study", params: { id: study } })}>
                {title ?? words.aStudy}
              </a>{" "}
              · {looks === 1 ? when(last) : words.times(looks, when(last))}
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}

function OutOfSample({ report, chart, onDone }: { report: Report; chart?: EChartsOption; onDone(): void }) {
  const words = copy.outOfSample;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const nominated = report.runs?.find((run) => run.nominated);
  const accepted = report.acceptance;
  if (!accepted && !(report.state === "completed" && nominated)) return null;
  const run = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await capability("study.evaluate", { study_id: report.study_id });
      onDone();
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card id="report-holdout" title={words.title}>
      {accepted ? (
        <>
          <TableViewport label={words.label}>
          <table className="table numeric">
            <thead>
              <tr>
                <th />
                <th>{words.search}</th>
                <th>{words.holdout}</th>
              </tr>
            </thead>
            <tbody>
              {(["net_return", "annual_return", "sharpe", "max_drawdown"] as const).map((key) => (
                <tr key={key}>
                  <td>{METRIC[key]}</td>
                  <td>{key === "sharpe" ? number(nominated?.metrics?.[key], 2) : percent(nominated?.metrics?.[key])}</td>
                  <td>{key === "sharpe" ? number(accepted.metrics[key], 2) : percent(accepted.metrics[key])}</td>
                </tr>
              ))}
              <tr>
                <td>{words.benchmark}</td>
                <td>{percent(nominated?.account?.benchmark_return)}</td>
                <td>{percent(accepted.account?.benchmark_return)}</td>
              </tr>
            </tbody>
          </table>
          </TableViewport>
          {chart ? <Figure {...(report.acceptance?.account ? FIGURE.holdout(report.acceptance.account) : { title: copy.figures.holdoutTitle })}><Chart option={chart} label={words.chart} /></Figure> : null}
          {(() => {
            const recon = accepted.internal_reconciliation;
            const delistCnt = delistingSettlementCount(accepted.delisting_settlements);
            if (!recon && delistCnt === 0) return null;
            const reconFailed = recon ? (recon.numeric_checks_passed === false || recon.passed === false || (recon.exception_count ?? 0) > 0) : false;
            const maxDiff = recon ? (recon.ledger_reconciliation?.max_cash_residual ?? recon.max_cash_residual ?? recon.max_abs_diff) : undefined;
            return (
              <div className="stack" style={{ gap: 6, marginTop: 10 }} data-holdout-reconciliation="true">
                {recon ? (
                  <div className={`verdict-line ${reconFailed ? "warn" : "plain"}`}>
                    <span className="dot" />
                    <span>
                      {reconFailed
                        ? wave3.report.reconMismatch(typeof maxDiff === "number" ? wave3.report.maxDiff(maxDiff.toExponential(2)) : "")
                        : wave3.report.reconVerified(typeof maxDiff === "number" ? wave3.report.maxDiff(maxDiff.toExponential(2)) : "")}
                    </span>
                  </div>
                ) : null}
                {delistCnt > 0 ? (
                  <div className="note warn" role="note" data-holdout-delistings="true">
                    {wave3.report.delistingSettlements(delistCnt)}
                  </div>
                ) : null}
              </div>
            );
          })()}
          <HoldoutHistory report={report} />
        </>
      ) : (
        <>
          <div className="row between wrap">
            <span className="muted">{words.replayOnce}</span>
            <button
              className="button small"
              disabled={busy}
              onClick={() => {
                const earlier = report.holdout_history?.length ?? 0;
                const reused = earlier ? words.reused(earlier === 1 ? words.anEarlierStudy : copy.history.studies(earlier)) : "";
                void confirmDialog(words.confirm(reused)).then((ok) => { if (ok) void run(); });
              }}
            >
              {busy ? words.running : words.run}
            </button>
          </div>
          <HoldoutHistory report={report} />
        </>
      )}
      <ErrorNote error={error} />
    </Card>
  );
}

/** What the test said once the report was written: the version it proposed beside the version in use, on days the search
 * never saw, under the strategy's rules. It can overturn what the search suggested, so it sits with the conclusion. */
function Afterwards({ afterwards }: { afterwards: NonNullable<Report["afterwards"]> }) {
  const { verdict } = afterwards;
  const words = copy.afterwards;
  return (
    <div className={`verdict-line ${verdict.better ? "good" : "warn"}`} style={{ margin: "10px 0 4px" }}>
      <span className="dot" />
      <span>
        <strong>{words.head(span(afterwards.window), verdict.better ? words.better : words.notBetter)}</strong>{" "}
        {words.body(percent(afterwards.candidate.excess_return), percent(afterwards.in_use.excess_return))}
        {verdict.better ? joins.end : words.reasons(verdict.reasons.map((reason) => reason.charAt(0).toLowerCase() + reason.slice(1)).join(joins.list))}{" "}
        <a className="link-button" {...pageLink({ page: "strategy", params: { id: afterwards.strategy } })}>
          {words.open}
        </a>
      </span>
    </div>
  );
}
