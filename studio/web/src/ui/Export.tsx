// Export (platform design §46.4): one document, built from an output's body and what it carries, or from a whole
// research report, written as Markdown, as a Word document, or printed to PDF. Everything runs in this browser; charts
// a report page draws go in as images, drawn for paper whatever the screen's theme.

import type { EChartsOption } from "echarts";
import MarkdownIt from "markdown-it";
import { useEffect, useRef, useState } from "react";
import { call, fetchQuery, get } from "../api.ts";
import { Icon } from "./icons.tsx";
import { ErrorNote } from "./kit.tsx";
import { number, percent } from "./numbers.ts";
import type { OutputPage } from "./outputs.tsx";
import { MenuButton, MenuItem } from "./menu.tsx";
import { comparisonReference, type WorkspaceNameCatalog, workspaceNames } from "./names.ts";
import type { Report } from "../pages/Report.tsx";
import { deepestDrawdown, drawdownNote } from "./drawdown.ts";
import { executionQualification, frequencyName, measurementLabel, setupExecutionFacts } from "../pages/ReportSetup.tsx";
import { auditReferenceLabel } from "../pages/ReportAudit.tsx";
import { loadChartRuntime } from "./Chart.tsx";
import { withExportLightPalette } from "./appearance.ts";
import { formatOf } from "../../../src/shared/formats.ts";
import { FORMAT_NAMES } from "./sharedText.ts";
import { documentBody } from "../assets/content.ts";
import { reportModule } from "./pageModules.ts";
import { disciplineExportMarkdown } from "./exportDiscipline.ts";
import { localizeFactorName, pitOmissionDisclosure, quantMethodExportMarkdown, selectSetupQuantRun } from "./quantMethods.ts";
import { humanFactorTitle } from "./factorTitle.ts";
import { localizeAttributionMethod, localizeConstruction, localizeDataLimitation, localizeObjective, localizeUniverseFilter } from "./reportLocale.ts";
import { isUnpromotedSpotlight } from "./reportSpotlight.ts";
import { report as reportCatalog } from "../i18n/report.ts";
import { ui } from "../i18n/ui.ts";
import { wave3 } from "../i18n/wave3.ts";

const copy = ui.exportDoc;

type Block = { markdown: string; role?: "references" } | { image: { caption: string; png: string } };
export type ExportDocument = { title: string; blocks: Block[] };
type ExportOptions = { images?: boolean };

type Metrics = Record<string, number | null | undefined>;
type ReportReading = typeof import("../pages/Report.tsx");

const list = (items: readonly string[] | undefined) => (items?.length ? items.map((item) => `- ${item}`).join("\n") : "");
const cell = (text: string) => text.replace(/([\\|`*_\[\]<>])/g, "\\$1").replace(/\r?\n/g, " ");

type ChartImage = (build: () => EChartsOption, caption: string) => Block;

/** Load the same engine once for an export, then keep its existing synchronous image/section order. */
async function loadChartImage(images = true): Promise<ChartImage> {
  if (!images) return (_build, caption) => ({ markdown: `_${copy.chartPlaceholder(caption)}_` });
  const echarts = await loadChartRuntime();
  return (build, caption) => {
    // Resolve paper-light tokens in-memory without mutating document.documentElement.dataset.theme (0 dark-mode flash; DTS-R-UX-12).
    const option = withExportLightPalette(build);
    // At the document's 600px placement, 12px labels read as 8pt. The bitmap stays 2700×1140.
    const chart = echarts.init(document.createElement("div"), undefined, { renderer: "canvas", width: 675, height: 285 });
    try {
      chart.setOption({ ...option, animation: false });
      return { image: { caption, png: chart.getDataURL({ type: "png", pixelRatio: 4, backgroundColor: "#ffffff" }) } };
    } finally {
      chart.dispose();
    }
  };
}

/** A research report as blocks: its conclusion, figures, curve and limitations; `full` adds the setup, every strategy,
 * the search and the sources, as the report page has them. `heading` titles it inside another document. */
const table = (headers: string[], rows: string[][]) => `| ${headers.map(cell).join(" | ")} |\n| ${headers.map(() => "---").join(" | ")} |\n${rows.map((row) => `| ${row.map(cell).join(" | ")} |`).join("\n")}`;
const measured = () => [copy.measure, copy.recordedValue];
const factsTable = (title: string, rows: [string, string][]) => `### ${title}\n\n${table(measured(), rows)}`;
const interval = (value: [number, number] | null | undefined, digits = 2) => value ? copy.range(number(value[0], digits), number(value[1], digits)) : "—";

/** One report projection for all document formats. Attachments use the declared summary; a report's own export
 * includes its frozen definitions and the complete visible diagnostic/profile sections, with originals by reference. */
function reportBlocks(report: Report, reading: ReportReading, full: boolean, chartImage: ChartImage, heading?: string): Block[] {
  const strategies = (report.runs ?? []).filter((run) => run.purpose !== "factor" && run.metrics);
  const nominated = strategies.find((run) => run.nominated) ?? (strategies.length === 1 ? strategies[0] : undefined);
  const featured = (report.runs ?? []).find((run) => run.account);
  const localizedState = copy.statusLabels[report.state.toLowerCase()] ?? report.state;
  const text = [
    heading ?? "",
    `_${copy.status(localizedState)}${report.thread && report.thread.versions.length > 1 ? copy.researchVersion(report.thread.position, report.thread.versions.length) : ""}${report.narrative_version && report.narrative_version > 1 ? copy.narrativeRevision(report.narrative_version) : ""}_`,
    // The whole report reads under headings, as Limitations and Next steps do; a report inside another document keeps labels.
    `${full ? `## ${copy.conclusion}\n\n` : `**${copy.conclusionLabel}** `}${report.narrative.verdict ?? (report.state === "completed" ? copy.noConclusion : copy.unfinished(localizedState))}`,
    report.narrative.findings?.length ? `${full ? `## ${copy.findings}` : `**${copy.findings}**`}\n\n${list(report.narrative.findings)}` : "",
    report.setup?.data.simulated ? `_${copy.onSimulated}_` : "",
    nominated?.metrics && !full
      ? table([copy.strategy, copy.netAfterCosts, copy.sharpe, copy.maxDrawdown], [[nominated.candidate?.name ?? copy.selected, percent(nominated.metrics.net_return), number(nominated.metrics.sharpe, 2), percent(nominated.metrics.max_drawdown)]])
      : !nominated && featured?.metrics && !full
        ? table(
            [copy.strategy, copy.netAfterCosts, copy.sharpe, copy.maxDrawdown],
            [[
              isUnpromotedSpotlight(report, featured)
                ? `${featured.candidate?.name ?? copy.strategy} (${reportCatalog.page.bestSearchUnpromoted})`
                : (featured.candidate?.name ?? copy.strategy),
              percent(featured.metrics.net_return),
              number(featured.metrics.sharpe, 2),
              percent(featured.metrics.max_drawdown),
            ]],
          )
        : "",
    reading.holdoutText(report),
    !full ? comparisonReference(report).qualification : "",
  ];
  const blocks: Block[] = [{ markdown: text.filter(Boolean).join("\n\n") }];
  if (full) blocks.push(...fullReportBlocks(report, reading, chartImage));
  else if (featured?.account?.equity.length) blocks.push(chartImage(() => reading.curve(featured.account!, featured.candidate?.name ?? copy.strategy, featured.performance?.relative.status), [copy.curveCaption(featured.candidate?.name ?? copy.strategy, comparisonReference(report).name), drawdownNote(deepestDrawdown(featured.account!.drawdown))].filter(Boolean).join(" · ")));
  const after: string[] = [];
  if (report.narrative.limitations?.length) after.push(full ? `## ${copy.limitations}` : `**${copy.limitations}**`, list(report.narrative.limitations));
  if (full && report.narrative.next_steps?.length) after.push(`## ${copy.nextSteps}`, list(report.narrative.next_steps));
  if (after.length) blocks.push({ markdown: after.join("\n\n") });
  if (full) blocks.push(...reportAppendices(report));
  return blocks;
}

function fullReportBlocks(report: Report, reading: ReportReading, chartImage: ChartImage): Block[] {
  const blocks: Block[] = [];
  const add = (markdown: string) => blocks.push({ markdown });
  const figures = reading.reportFigures(report);
  const images = (section: (typeof figures)[number]["section"]) => {
    for (const figure of figures.filter((item) => item.section === section)) blocks.push(chartImage(figure.build, figure.caption));
  };
  const periods = reading.periodsOf(report.setup?.data.frequency);
  const protocol = (report.audit.request as { protocol?: { sell_tax?: unknown; performance?: Parameters<ReportReading["profileReading"]>[1] } } | null)?.protocol;
  if (report.setup) {
    const setup = report.setup;
    const { data, windows } = setup;
    const facts = setupExecutionFacts(setup, setup.costs.sell_tax_model ?? protocol?.sell_tax);
    const featuredForSetup = selectSetupQuantRun(report.runs);
    const quantMd = quantMethodExportMarkdown(
      featuredForSetup?.risk_model_summary,
      featuredForSetup?.portfolio_method_summary,
      [copy.measure, copy.recordedValue],
    );
    const localizedUniverse = setup.universe.map((item) => localizeUniverseFilter(item)).join(" · ");
    const localizedObjective = localizeObjective(setup.objective, reportCatalog.page);
    const localizedLimitations = data.limitations?.map((item) => localizeDataLimitation(item));
    add(`## ${copy.frozenSetup}\n\n**${copy.question}**\n\n${report.audit.objective}\n\n${table([copy.definition, copy.recordedValue], [
      [copy.dataSnapshot, `${data.name} · ${copy.instruments(data.instruments)} · ${frequencyName(data.frequency)}${data.simulated ? copy.simulatedTag : ""}`],
      [copy.dataCoverage, data.search_capped ? reportCatalog.page.searchDataThrough(data.effective_end ?? data.end) : copy.range(data.start, data.end)], [copy.universe, localizedUniverse],
      [copy.trainingCutoff, windows.train_end ?? copy.notRecorded], [copy.searchPeriod, copy.range(windows.search[0], windows.search[1])],
      [copy.reservedEvaluation, copy.range(windows.acceptance[0], windows.acceptance[1])], [copy.predictionHorizon, periods(setup.horizon)],
      [copy.objective, localizedObjective],
    ])}\n\n${factsTable(copy.declaredExecution, [...facts.essential, ...facts.additional])}${quantMd ? `\n\n${quantMd}` : ""}${executionQualification(setup) ? `\n\n**${copy.qualificationLabel}** ${executionQualification(setup)}` : ""}${localizedLimitations?.length ? `\n\n### ${copy.coverageQualifications}\n\n${list(localizedLimitations)}` : ""}`);
  }
  const signals = (report.runs ?? []).filter((run) => run.purpose === "factor");
  const diagnosed = report.runs?.find((run) => run.diagnostics);
  if (diagnosed?.diagnostics) {
    const d = diagnosed.diagnostics;
    const p = d.ic_p_value == null ? copy.pNotRecorded : d.ic_p_value < 0.001 ? copy.pBelow : copy.pEquals(number(d.ic_p_value, 3));
    add(`## ${copy.signalDiagnostics}\n\n${diagnosed.candidate?.name ? `**${copy.signalLabel}** ${cell(diagnosed.candidate.name)}\n\n` : ""}${copy.signalScope(periods(d.horizon), number(d.ic_days, 0), number(d.label_pairs, 0))}${p}${d.horizons.length > 1 || signals.length > 1 ? copy.noMultipleTesting : ""}\n\n${table(measured(), [
      ["IC", number(d.ic, 3)], ["Rank IC", number(d.rank_ic, 3)], ["ICIR", number(d.icir, 2)], [copy.tStatistic, number(d.ic_t_statistic, 2)],
      [copy.icInterval, d.ic_confidence_lower != null && d.ic_confidence_upper != null ? interval([d.ic_confidence_lower, d.ic_confidence_upper], 3) : "—"],
    ])}${d.horizons.length > 1 ? `\n\n### ${copy.predictionHorizons}\n\n${table([copy.horizon, "IC", "Rank IC", copy.tStatistic, copy.icInterval], d.horizons.map((row) => [periods(row.horizon), number(row.ic, 3), number(row.rank_ic, 3), number(row.ic_t_statistic, 2), row.ic_confidence_lower != null && row.ic_confidence_upper != null ? interval([row.ic_confidence_lower, row.ic_confidence_upper], 3) : "—"]))}` : ""}${d.groups.length ? `\n\n### ${copy.signalGroups}\n\n${table([copy.group, copy.meanForwardReturn], d.groups.map((row) => [String(row.group), percent(row.mean_forward_return, 3)]))}` : ""}\n\n${factsTable(copy.signalStability, [[copy.groupSpread, percent(d.spread?.mean, 3)], [copy.spreadPositive, percent(d.spread?.positive_fraction, 0)], [copy.rankAutocorrelation, number(d.stability?.rank_autocorrelation, 2)], [copy.topGroupTurnover, percent(d.stability?.top_group_turnover, 0)], [copy.coverage, percent(d.coverage, 0)]])}`);
    images("signal");
  }
  if (signals.length > 1) add(`### ${copy.signalsTested}\n\n${table([copy.signal, "IC", "Rank IC", copy.state], signals.map((run) => [run.candidate?.name ?? run.run_id, number(run.diagnostics?.ic ?? run.metrics?.ic, 3), number(run.diagnostics?.rank_ic ?? run.metrics?.rank_ic, 3), copy.statusLabels[run.status.toLowerCase()] ?? run.status]))}`);
  const strategies = (report.runs ?? []).filter((run) => run.purpose !== "factor" && run.metrics);
  const reference = comparisonReference(report);
  if (strategies.length) {
    const strategyLabel = (run: (typeof strategies)[number]) => {
      const base = run.candidate?.name ?? run.run_id;
      return isUnpromotedSpotlight(report, run) ? `${base} (${reportCatalog.page.bestSearchUnpromoted})` : base;
    };
    add(`## ${copy.strategiesCompared}\n\n${table([copy.strategy, copy.netReturn, reference.label, copy.sharpe, copy.maxDrawdown], strategies.map((run) => [strategyLabel(run), percent(run.metrics?.net_return), percent(run.metrics?.excess_return), number(run.metrics?.sharpe, 2), percent(run.metrics?.max_drawdown)]))}\n\n${table([copy.strategy, copy.sharpeRange, reference.aheadLabel, copy.atDoubleCosts, copy.meanCash, copy.executionCosts], strategies.map((run) => [strategyLabel(run), interval(run.evidence?.sharpe_interval), percent(run.evidence?.ahead_of_universe, 0), percent(run.evidence?.net_return_double_costs), percent(run.evidence?.cash_weight?.mean, 1), number(run.metrics?.total_execution_cost, 2)]))}\n\n${reference.description}${copy.strategiesNote}`);
    for (const run of strategies) {
      if (run.candidate) {
        const readableInputs = run.candidate.inputs.map((input, idx) => {
          const title = run.candidate!.describes?.[idx] || humanFactorTitle(input);
          return input && title.trim() !== input.trim() ? `${title}（\`${input}\`）` : `\`${input}\``;
        });
        add(`### ${cell(run.candidate.name)} · ${copy.recordedConstruction}\n\n${list(readableInputs)}${run.candidate.definitions ? `\n\n${table([copy.input, copy.recordedDefinition], Object.entries(run.candidate.definitions).map(([key, value]) => [key, value ?? copy.notRecorded]))}` : ""}\n\n${localizeConstruction(run.candidate.construction)}${run.candidate.refits ? `\n\n${copy.refits(String(run.candidate.refits.refits), String(run.candidate.refits.no_direction), String(run.candidate.refits.policy))}` : ""}`);
      }
      if (run.evidence?.years && run.evidence.years.length > 1) add(`### ${cell(run.candidate?.name ?? copy.strategy)} · ${copy.calendarYears}\n\n${table([copy.year, copy.recordedDates, copy.netReturn, copy.universeReturn], run.evidence.years.map((row) => [row.year, copy.range(row.start, row.end), percent(row.net_return), percent(row.universe_return)]))}`);
    }
    images("strategy");
  }
  const featured = report.runs?.find((run) => run.account);
  if (featured?.performance) {
    const performance = featured.performance;
    const profile = reading.profileReading(performance, protocol?.performance, periods);
    const featuredBase = featured.candidate?.name ?? copy.strategy;
    const featuredHeading = isUnpromotedSpotlight(report, featured)
      ? `${featuredBase} (${reportCatalog.page.bestSearchUnpromoted})`
      : featuredBase;
    add(`## ${cell(featuredHeading)} · ${copy.riskProfile}\n\n${profile.description}\n\n${factsTable(copy.riskAndReturn, profile.risk)}\n\n${factsTable(copy.drawdownRecovery, profile.drawdowns)}\n\n### ${profile.relativeTitle}\n\n${profile.relativeDefinition}\n\n${table(measured(), profile.relative)}\n\n${factsTable(copy.exposureChecks, profile.exposure)}`);
    if (performance.months.length) add(`### ${copy.byMonth}\n\n${table([copy.month, copy.netReturn, copy.executionCostsCurrency], performance.months.map((row) => [row.period, percent(row.net_return), number(row.execution_cost, 2)]))}`);
    if (performance.regimes?.length) add(`### ${copy.byCondition}\n\n${table([copy.condition, copy.sessions, copy.strategy, copy.benchmark, copy.beatBenchmark, copy.sharpe], performance.regimes.map((row) => [reading.marketConditionLabel(row.regime), String(row.sessions), percent(row.net_return), percent(row.benchmark_return), percent(row.beat_benchmark_fraction, 0), number(row.annual_sharpe, 2)]))}\n\n${copy.conditionsNote(performance.regime_window ?? 20)}`);
    if (performance.attribution) {
      const a = performance.attribution;
      const attrPit = pitOmissionDisclosure(a.omitted_styles);
      add(`### ${copy.returnSource}\n\n${table([copy.component, copy.contribution], Object.entries(a.attribution).map(([key, value]) => [reading.attributionLabel(key), percent(value)]))}\n\n${localizeAttributionMethod(a.method)}${attrPit ? `\n\n> ${attrPit}` : ""}\n\n${table([copy.style, copy.averageExposure], a.styles.map((key) => [localizeFactorName(key), number(a.exposure.average[key], 2)]))}${a.industries?.length ? `\n\n${table([copy.industry, copy.portfolio, copy.universe, copy.active], a.industries.map((row) => [row.industry, percent(row.portfolio, 1), percent(row.benchmark, 1), percent(row.active)]))}` : ""}`);
    }
    const delistCountOf = (val: unknown): number => {
      if (!val) return 0;
      if (Array.isArray(val)) return val.length;
      if (typeof val === "object") {
        const obj = val as { count?: number; events?: unknown[] };
        if (typeof obj.count === "number" && Number.isFinite(obj.count)) return obj.count;
        if (Array.isArray(obj.events)) return obj.events.length;
      }
      return 0;
    };
    const featuredDelistCnt = delistCountOf(featured.delisting_settlements);
    if (featured.internal_reconciliation || featuredDelistCnt > 0) {
      const rows: [string, string][] = [];
      if (featured.internal_reconciliation) {
        const recon = featured.internal_reconciliation;
        const reconFailed = recon.numeric_checks_passed === false || recon.passed === false || (recon.exception_count ?? 0) > 0;
        const maxDiff = recon.ledger_reconciliation?.max_cash_residual ?? recon.max_cash_residual ?? recon.max_abs_diff;
        rows.push([
          wave3.report.reconLabel,
          `${reconFailed ? wave3.report.reconStatusMismatch : wave3.report.reconStatusVerified}${typeof maxDiff === "number" ? wave3.report.maxDiff(maxDiff.toExponential(2)) : ""}`,
        ]);
      }
      if (featuredDelistCnt > 0) rows.push([wave3.report.delistingLabel, String(featuredDelistCnt)]);
      if (rows.length) add(factsTable(wave3.report.ledgerIntegrityTitle, rows));
    }
    if (featured.stress?.scenarios?.length) {
      add(
        `### ${wave3.report.stressTableLabel}\n\n${table(
          [wave3.report.scenario, wave3.report.netReturn, wave3.report.sharpe, wave3.report.maxDrawdown],
          featured.stress.scenarios.map((row) => [
            row.label && !/^[0-9.]+x_cost_delay_\d+$/i.test(row.label)
              ? row.label
              : wave3.report.scenarioFallback(row.cost_multiplier ?? row.multiplier ?? 1, row.execution_delay_bars ?? row.delay_bars ?? 0),
            percent(row.net_return),
            number(row.sharpe, 2),
            percent(row.max_drawdown),
          ]),
        )}`,
      );
    }
    if (featured.stress?.capacity_curve?.length) {
      add(
        `### ${wave3.report.capacityTableLabel}\n\n${table(
          [wave3.report.scaleCol, wave3.report.initialCashCol, wave3.report.netReturn, wave3.report.sharpe, wave3.report.maxDrawdown, wave3.report.reconciledCol],
          featured.stress.capacity_curve.map((row) => [
            row.capital_multiplier != null ? `${row.capital_multiplier}×` : "—",
            row.initial_cash != null ? number(row.initial_cash, 0) : "—",
            percent(row.net_return),
            number(row.sharpe, 2),
            percent(row.max_drawdown),
            row.numeric_checks_passed === false ? wave3.report.reconStatusMismatch : wave3.report.reconStatusVerified,
          ]),
        )}`,
      );
    }
    images("profile");
  }
  add(disciplineExportMarkdown(report, strategies.length));
  const walk = report.selection?.walk_forward;
  if (walk) add(`### ${copy.walkForward}\n\n${table(measured(), [[copy.state, copy.statusLabels[walk.status.toLowerCase()] ?? walk.status], [copy.folds, number(walk.folds, 0)], [copy.laterObservations, number(walk.observations, 0)], [copy.statistic, walk.statistic ?? copy.notRecorded], [copy.meanRankPercentile, percent(walk.mean_test_rank_percentile, 0)], [copy.selectionChanges, number(walk.switches, 0)]])}${walk.compound_return ? `\n\n${table([copy.method, copy.compoundReturn], Object.entries(walk.compound_return).map(([key, value]) => [key.replace(/_/g, " "), percent(value)]))}` : ""}${walk.score ? `\n\n${table([copy.method, copy.recordedScore], Object.entries(walk.score).map(([key, value]) => [key.replace(/_/g, " "), number(value, 3)]))}` : ""}`);
  if (report.acceptance) {
    const accRows: [string, string][] = [
      [copy.netAfterCosts, percent(report.acceptance.metrics.net_return)],
      [copy.sharpe, number(report.acceptance.metrics.sharpe, 2)],
      [copy.maxDrawdown, percent(report.acceptance.metrics.max_drawdown)],
    ];
    const accRecon = report.acceptance.internal_reconciliation;
    if (accRecon) {
      const reconFailed = accRecon.numeric_checks_passed === false || accRecon.passed === false || (accRecon.exception_count ?? 0) > 0;
      const maxDiff = accRecon.ledger_reconciliation?.max_cash_residual ?? accRecon.max_cash_residual ?? accRecon.max_abs_diff;
      accRows.push([
        wave3.report.holdoutReconLabel,
        `${reconFailed ? wave3.report.reconStatusMismatch : wave3.report.reconStatusVerified}${typeof maxDiff === "number" ? wave3.report.maxDiff(maxDiff.toExponential(2)) : ""}`,
      ]);
    }
    const accDelist = report.acceptance.delisting_settlements;
    const accDelistCnt = Array.isArray(accDelist)
      ? accDelist.length
      : accDelist && typeof accDelist === "object"
        ? ((accDelist as { count?: number; events?: unknown[] }).count ?? (accDelist as { events?: unknown[] }).events?.length ?? 0)
        : 0;
    if (accDelistCnt > 0) accRows.push([wave3.report.delistingLabel, String(accDelistCnt)]);
    add(`## ${copy.reservedEvaluation}\n\n${reading.holdoutText(report) ?? copy.reservedRecorded}\n\n${table(measured(), accRows)}`);
    images("holdout");
  } else add(copy.noReserved);
  if (report.afterwards) {
    const check = report.afterwards;
    add(`## ${copy.afterStudy}\n\n${copy.afterState(copy.statusLabels[check.state.toLowerCase()] ?? check.state, check.window[0], check.window[1])}\n\n${table([copy.method, copy.netReturn, copy.relativeReturn, copy.maxDrawdown], [[copy.versionInUse, percent(check.in_use.net_return), percent(check.in_use.excess_return), percent(check.in_use.max_drawdown)], [copy.candidate, percent(check.candidate.net_return), percent(check.candidate.excess_return), percent(check.candidate.max_drawdown)]])}${check.verdict ? `\n\n${check.verdict.better_means}\n\n${list(check.verdict.reasons)}` : ""}`);
  }
  return blocks;
}

function reportAppendices(report: Report): Block[] {
  const blocks: Block[] = [];
  const definitions = Object.entries(report.setup?.semantics ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === "string");
  const qualification = comparisonReference(report).qualification;
  if (definitions.length) blocks.push({ markdown: `## ${copy.measurementDefinitions}\n\n${copy.definitionsNote}\n\n${definitions.map(([key, value]) => `### ${measurementLabel(key)}\n\n${value}${key === "against_the_universe" && qualification ? `\n\n**${copy.recordedViewQualification}** ${qualification}` : ""}`).join("\n\n")}` });
  const budget = report.setup?.semantics?.execution_budget;
  if (budget && typeof budget === "object") blocks.push({ markdown: `### ${copy.executionBudget}\n\n${table([copy.definition, copy.recordedValue], [[copy.timeoutPerRun, typeof budget.per_numerical_run_seconds === "number" ? copy.seconds(number(budget.per_numerical_run_seconds, 0)) : copy.notRecorded], [copy.experimentSlots, number(budget.experiment_slots, 0)]])}${budget.scope ? `\n\n${budget.scope}` : ""}` });
  const rows = report.audit.evidence_refs.map((reference) => {
    const id = reference.split(":", 1)[0]!;
    const candidate = report.runs?.find((run) => run.artifact_id === id)?.candidate?.name;
    return [`${auditReferenceLabel(report.audit, reference)}${candidate ? ` · ${candidate}` : ""}`, reference];
  });
  blocks.push({ role: "references", markdown: `## ${copy.sourceReferences}\n\n${copy.referencesIntro(report.study_id, report.experiments, new Date(report.created * 1000).toISOString().replace("T", " ").slice(0, 19))}\n\n${copy.referencesNote}${rows.length ? `\n\n${table([copy.originalSource, copy.exactReference], rows)}` : ""}` });
  return blocks;
}

const readReport = (id: string, run?: string) => fetchQuery(get<Report>(`/api/studies/${id}/report${run ? `?run=${encodeURIComponent(run)}` : ""}`));
const loadReportReading = reportModule;

/** A report's current selected view, including its complete visible sections and its immutable originals by reference. */
export async function reportDocument(source: string | Report, run?: string, options: ExportOptions = {}): Promise<ExportDocument> {
  const [report, reading, chartImage] = await Promise.all([typeof source === "string" ? readReport(source, run) : Promise.resolve(source), loadReportReading(), loadChartImage(options.images !== false)]);
  return { title: report.title ?? report.audit.objective.slice(0, 120), blocks: reportBlocks(report, reading, true, chartImage) };
}

/** An output: where it came from, its body, then what it carries (each report's conclusion, figures and curve; a
 * ranking's table; a document's text; a dataset, factor or strategy in a line) and what it rests on.
 * When exporting a viewed publication snapshot, uses the exact frozen study reports and file bytes of that snapshot. */
export async function outputDocument(source: string | { id: string; publication?: string } | OutputPage, options: ExportOptions = {}): Promise<ExportDocument> {
  const output = typeof source === "string"
    ? await fetchQuery(get<OutputPage>(`/api/outputs/${source}`))
    : "text" in source
      ? source
      : await fetchQuery(get<OutputPage>(`/api/outputs/${source.id}${source.publication ? `?publication=${encodeURIComponent(source.publication)}` : ""}`));
  const snapshot = output.snapshot;
  const studies = output.attachments.filter((item) => !item.missing && item.kind === "study");
  const readStudyForExport = (item: OutputPage["attachments"][number]) =>
    snapshot && typeof item.published_index === "number"
      ? fetchQuery(get<Report>(`/api/outputs/${output.id}/publications/${snapshot.publication}/attachments/${item.published_index}`))
      : readReport(item.id);
  const [reports, reading, chartImage] = await Promise.all([
    Promise.all(studies.map(async (item) => [item.ref, await readStudyForExport(item)] as const)).then((rows) => new Map(rows)),
    studies.length ? loadReportReading() : Promise.resolve(undefined),
    studies.length ? loadChartImage(options.images !== false) : Promise.resolve(undefined),
  ]);
  const stamp = snapshot ? snapshot.at : output.updated;
  const from = [
    output.agent,
    output.from?.title ?? (output.source.conversation_removed ? copy.deletedConversation : undefined),
    snapshot ? copy.publishedSnapshot(snapshot.publication) : output.versions > 1 ? copy.version(output.versions) : undefined,
    `${new Date(stamp * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`,
  ].filter(Boolean).join(" · ");
  const blocks: Block[] = [{
    markdown: [
      `_${from}${output.labels.includes("simulated") ? copy.onSimulatedTag : ""}_`,
      snapshot && !snapshot.matches_current_body ? `_${copy.historicalSnapshot}_` : "",
      output.state !== "current" ? `_${copy.noLongerHolds}_` : "",
      documentBody(output.text, output.title),
    ].filter(Boolean).join("\n\n"),
  }];
  for (const item of output.attachments) {
    if (item.missing) { blocks.push({ markdown: copy.attachmentUnavailable(cell(item.title), cell(item.ref)) }); continue; }
    if (item.kind === "study") {
      const report = reports.get(item.ref)!;
      const title = report.title ?? item.title;
      blocks.push(...reportBlocks(report, reading!, false, chartImage!, title === output.title ? `## ${copy.supportingReport}` : `## ${copy.researchReportTitled(cell(title))}`));
    }
    else if (item.kind === "comparison" && item.ranking) {
      const ranking = (item.ranking.ranking ?? []) as { candidate: string; metrics?: Metrics }[];
      blocks.push({ markdown: `## ${item.title}\n\n| | ${copy.strategy} | ${copy.netAfterCosts} | ${copy.sharpe} | ${copy.maxDrawdown} |\n| --- | --- | --- | --- | --- |\n${ranking.map((row, index) => `| ${index + 1} | ${cell(row.candidate)} | ${percent(row.metrics?.net_return)} | ${number(row.metrics?.sharpe, 2)} | ${percent(row.metrics?.max_drawdown)} |`).join("\n")}\n\n${item.line ?? ""}` });
    } else if (item.kind === "file") {
      const text = snapshot && typeof item.published_index === "number"
        ? await fetch(`/api/outputs/${output.id}/publications/${snapshot.publication}/attachments/${item.published_index}`).then((res) => (res.ok ? res.text() : null)).catch(() => null)
        : (await fetchQuery(get<{ text: string | null }>(`/api/files/content?path=${encodeURIComponent(item.id)}`))).text;
      if (text !== null) blocks.push({ markdown: `## ${item.title}\n\n${/\.md$/i.test(item.id) ? text.replace(/^#{1,6}\s/gm, "### ") : `\`\`\`\n${text}\n\`\`\``}` });
    } else blocks.push({ markdown: `**${copy.recordLine(copy.kind[item.kind] ?? copy.record, item.title)}** ${item.line ?? ""}` });
  }
  if (output.evidence_items.length) {
    const names = await fetchQuery({ ...call<WorkspaceNameCatalog>("workspace.overview"), maxAge: 60_000 }).then(workspaceNames).catch(() => undefined);
    let recorded = 0;
    let execution = 0;
    const rows = output.evidence_items.map((item) => {
      const known = item.target?.params.id ? names?.get(item.target.params.id) : undefined;
      const label = known ?? (item.label !== item.handle && !/^Dataset data-/.test(item.label) ? item.label : /^data-/.test(item.handle) ? copy.evidenceDataSnapshot : /^run-/.test(item.handle) ? copy.executionReference(++execution) : copy.recordedEvidence(++recorded));
      return `| ${cell(label)} | ${cell(item.handle)} |`;
    });
    blocks.push({ role: "references", markdown: `## ${copy.sourceReferences}\n\n${copy.exactReferencesNote}\n\n| ${copy.source} | ${copy.exactReference} |\n| --- | --- |\n${rows.join("\n")}` });
  }
  return { title: output.title, blocks };
}

function fileName(title: string, extension: string): string {
  return `${title.replace(/[\\/:*?"<>|#]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80) || copy.fileName}.${extension}`;
}

function save(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const link = Object.assign(document.createElement("a"), { href: url, download: name });
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

/** Download the loaded file exactly, without a document wrapper, newline conversion or a second backend read. */
export function FileDownload({ path, text, className = "button secondary small" }: { path: string; text: string; className?: string }) {
  const [error, setError] = useState<unknown>();
  useEffect(() => setError(undefined), [path, text]);
  const format = formatOf(path);
  const download = () => {
    try {
      const type = format === "csv" ? "text/csv" : format === "json" ? "application/json" : "text/plain";
      save(new Blob([text], { type: `${type};charset=utf-8` }), path.split("/").at(-1) || "file.txt");
      setError(undefined);
    } catch (failure) { setError(failure); }
  };
  return <div className="file-download"><button className={className} title={copy.downloadHint} onClick={download}><Icon name="download" size={13} /> {copy.download(FORMAT_NAMES[format])}</button><ErrorNote error={error} /></div>;
}

/** Markdown keeps the text; a chart is named where it stands, since a Markdown file carries no picture of its own. */
export function saveMarkdown(doc: ExportDocument): void {
  const text = [`# ${doc.title}`, ...doc.blocks.map((block) => ("markdown" in block ? block.markdown : `_${copy.chartPlaceholder(block.image.caption)}_`))].join("\n\n");
  save(new Blob([`${text}\n`], { type: "text/markdown;charset=utf-8" }), fileName(doc.title, "md"));
}

const parser = new MarkdownIt({ html: false, linkify: true });
type Token = ReturnType<typeof parser.parse>[number];
const escapeHtml = (text: string) => text.replace(/[&<>"]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[character]!);
// Text may cite images; only the app's captured image blocks are embedded automatically.
parser.renderer.rules.image = (tokens, index) => `<span class="export-image-reference">${escapeHtml(copy.imageReference(tokens[index]!.content || copy.image))}</span>`;

/** The printed document: the same blocks as HTML in a frame of its own, sent to the browser's print, where the user
 * chooses Save as PDF. */
export function printPdf(doc: ExportDocument): void {
  const body = doc.blocks.map((block) => ("markdown" in block ? `<section${block.role === "references" ? ' class="export-references"' : ""}>${parser.render(block.markdown)}</section>` : `<figure><img src="${block.image.png}" alt="${escapeHtml(block.image.caption)}"><figcaption>${escapeHtml(block.image.caption)}</figcaption></figure>`)).join("\n");
  const frame = document.createElement("iframe");
  frame.setAttribute("aria-hidden", "true");
  Object.assign(frame.style, { position: "fixed", width: "0", height: "0", border: "0", right: "0", bottom: "0" });
  frame.srcdoc = `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(doc.title)}</title><style>${PRINT}</style></head><body><h1>${escapeHtml(doc.title)}</h1>${body}</body></html>`;
  frame.onload = () => {
    frame.contentWindow?.focus();
    frame.contentWindow?.print();
    setTimeout(() => frame.remove(), 60_000);
  };
  document.body.append(frame);
}

const PRINT = `
@page { margin: 18mm 16mm; @bottom-right { content: "RAQS · " counter(page) " / " counter(pages); font-family: Arial, sans-serif; font-size: 8pt; color: #626d81; } }
body { margin: 0; font: 11pt/1.55 -apple-system, "Helvetica Neue", "PingFang SC", Arial, sans-serif; color: #161b25; }
h1 { font-size: 20pt; margin: 0 0 6pt; } h2 { font-size: 14pt; margin: 18pt 0 6pt; } h3 { font-size: 12pt; margin: 14pt 0 4pt; }
table { border-collapse: collapse; margin: 8pt 0; font-variant-numeric: tabular-nums; } th, td { border-bottom: 0.5pt solid #c9d0db; padding: 3pt 8pt; text-align: left; }
th { font-weight: 600; } code, pre { font-family: Menlo, monospace; font-size: 9.5pt; } pre { white-space: pre-wrap; background: #f4f6f9; padding: 6pt; }
figure { margin: 10pt 0; break-inside: avoid; } img { max-width: 100%; } figcaption { font-size: 9pt; color: #526074; }
h1, h2, h3, h4 { break-after: avoid; } p, li { orphans: 2; widows: 2; }
thead { display: table-header-group; } tr { break-inside: avoid; } td, th { overflow-wrap: anywhere; }
.export-references { break-inside: avoid; font-size: 9pt; line-height: 1.4; }
.export-references table { width: 100%; table-layout: fixed; } .export-references th, .export-references td { padding: 3pt 5pt; }
.export-references th:first-child { width: 33%; } .export-image-reference { font-style: italic; color: #526074; }
a { color: inherit; } em { color: #526074; }`;

/** The same blocks as a Word document: headings, paragraphs with their emphasis, lists, tables, code and the charts. */
export async function saveDocx(doc: ExportDocument): Promise<void> {
  const docx = await import("docx");
  const font = { ascii: "Arial", hAnsi: "Arial", eastAsia: "PingFang SC", cs: "Arial" };
  const codeFont = { ...font, ascii: "Menlo", hAnsi: "Menlo", cs: "Menlo" };
  const runs = (inline: Token | undefined, header = false) => {
    const out: (InstanceType<typeof docx.TextRun> | InstanceType<typeof docx.ExternalHyperlink>)[] = [];
    let bold = header;
    let italics = false;
    let strike = false;
    let linkHref: string | null = null;
    let linkChildren: InstanceType<typeof docx.TextRun>[] = [];
    const pushRun = (run: InstanceType<typeof docx.TextRun>) => {
      if (linkHref !== null) linkChildren.push(run);
      else out.push(run);
    };
    const emitTextWithMath = (raw: string) => {
      // Preserve inline/display LaTeX formulas ($...$ / $$...$$) distinctly without dropping math syntax (DTS-R-UX-12).
      const mathRe = /(\$\$[\s\S]+?\$\$|\$[^$\n]+?\$)/g;
      let last = 0;
      for (const m of raw.matchAll(mathRe)) {
        const at = m.index ?? 0;
        if (at > last) {
          pushRun(new docx.TextRun({ text: raw.slice(last, at), ...(bold ? { bold: true } : {}), ...(italics ? { italics: true } : {}), ...(strike ? { strike: true } : {}), ...(linkHref ? { style: "Hyperlink" } : {}) }));
        }
        const expr = m[0]!;
        pushRun(new docx.TextRun({ text: expr, font: codeFont, italics: true, ...(bold ? { bold: true } : {}), ...(strike ? { strike: true } : {}) }));
        last = at + expr.length;
      }
      if (last < raw.length) {
        pushRun(new docx.TextRun({ text: raw.slice(last), ...(bold ? { bold: true } : {}), ...(italics ? { italics: true } : {}), ...(strike ? { strike: true } : {}), ...(linkHref ? { style: "Hyperlink" } : {}) }));
      }
    };
    for (const token of inline?.children ?? []) {
      if (token.type === "strong_open" || token.type === "strong_close") bold = header || token.type === "strong_open";
      else if (token.type === "em_open" || token.type === "em_close") italics = token.type === "em_open";
      else if (token.type === "s_open" || token.type === "s_close") strike = token.type === "s_open";
      else if (token.type === "link_open") {
        const href = String(token.attrGet("href") ?? "");
        if (/^https?:\/\//i.test(href) || /^mailto:/i.test(href)) {
          linkHref = href;
          linkChildren = [];
        }
      } else if (token.type === "link_close") {
        if (linkHref !== null) {
          if (linkChildren.length) out.push(new docx.ExternalHyperlink({ link: linkHref, children: linkChildren }));
          linkHref = null;
          linkChildren = [];
        }
      } else if (token.type === "text") emitTextWithMath(token.content);
      else if (token.type === "code_inline") pushRun(new docx.TextRun({ text: token.content, font: codeFont, ...(bold ? { bold: true } : {}), ...(strike ? { strike: true } : {}) }));
      else if (token.type === "image") pushRun(new docx.TextRun({ text: copy.imageReference(token.content || copy.image), italics: true }));
      else if (token.type === "softbreak" || token.type === "hardbreak") pushRun(new docx.TextRun({ text: "", break: 1 }));
    }
    if (linkHref !== null && linkChildren.length) {
      out.push(new docx.ExternalHyperlink({ link: linkHref, children: linkChildren }));
    }
    return out;
  };
  const HEADING = [docx.HeadingLevel.HEADING_1, docx.HeadingLevel.HEADING_2, docx.HeadingLevel.HEADING_3, docx.HeadingLevel.HEADING_4];
  const children: (InstanceType<typeof docx.Paragraph> | InstanceType<typeof docx.Table>)[] = [new docx.Paragraph({ text: doc.title, heading: docx.HeadingLevel.TITLE })];
  for (const block of doc.blocks) {
    if ("image" in block) {
      const data = Uint8Array.from(atob(block.image.png.split(",")[1]!), (character) => character.charCodeAt(0));
      children.push(new docx.Paragraph({ keepNext: true, spacing: { before: 100, after: 60 }, children: [new docx.ImageRun({ type: "png", data, transformation: { width: 600, height: 253 }, altText: { name: block.image.caption, description: block.image.caption, title: block.image.caption } })] }));
      children.push(new docx.Paragraph({ spacing: { after: 160 }, children: [new docx.TextRun({ text: block.image.caption, italics: true, size: 18 })] }));
      continue;
    }
    const tokens = parser.parse(block.markdown, {});
    const lists: { ordered: boolean; number: number }[] = [];
    let quote = false;
    let rows: InstanceType<typeof docx.TableRow>[] | undefined;
    let cells: InstanceType<typeof docx.TableCell>[] = [];
    let tableHeader = false;
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index]!;
      switch (token.type) {
        case "thead_open":
          tableHeader = true;
          break;
        case "thead_close":
          tableHeader = false;
          break;
        case "heading_open":
          children.push(new docx.Paragraph({ heading: HEADING[Number(token.tag.slice(1)) - 1] ?? docx.HeadingLevel.HEADING_4, ...(block.role === "references" ? { pageBreakBefore: true } : {}), children: runs(tokens[index + 1]) }));
          index += 2;
          break;
        case "bullet_list_open":
        case "ordered_list_open":
          lists.push({ ordered: token.type === "ordered_list_open", number: 0 });
          break;
        case "bullet_list_close":
        case "ordered_list_close":
          lists.pop();
          break;
        case "blockquote_open":
        case "blockquote_close":
          quote = token.type === "blockquote_open";
          break;
        case "table_open":
          rows = [];
          break;
        case "tr_close":
          rows?.push(new docx.TableRow({ children: cells, tableHeader, cantSplit: true }));
          cells = [];
          break;
        case "th_open":
        case "td_open":
          cells.push(new docx.TableCell({ shading: token.type === "th_open" ? { fill: "F1F4F8" } : undefined, margins: { top: 70, bottom: 70, left: 100, right: 100 }, children: [new docx.Paragraph({ ...(block.role === "references" ? { style: "SourceReference", wordWrap: true } : {}), keepNext: token.type === "th_open", widowControl: true, spacing: { after: 0 }, children: runs(tokens[index + 1], token.type === "th_open") })] }));
          index += 2;
          break;
        case "table_close":
          if (rows?.length) {
            const rule = { style: docx.BorderStyle.SINGLE, size: 4, color: "C9D0DB" };
            const none = { style: docx.BorderStyle.NONE, size: 0, color: "FFFFFF" };
            // Word processors merge adjacent tables without a paragraph boundary, mixing their repeated headers.
            if (children.at(-1) instanceof docx.Table) children.push(new docx.Paragraph({ spacing: { before: 0, after: 100, line: 20, lineRule: docx.LineRuleType.EXACT } }));
            children.push(new docx.Table({ rows, width: { size: 100, type: docx.WidthType.PERCENTAGE }, borders: { top: none, bottom: rule, left: none, right: none, insideHorizontal: rule, insideVertical: none }, ...(block.role === "references" ? { layout: docx.TableLayoutType.FIXED, columnWidths: [3330, 6762] } : {}) }));
          }
          rows = undefined;
          break;
        case "paragraph_open": {
          const list = lists.at(-1);
          const inline = tokens[index + 1];
          if (list?.ordered) list.number += 1;
          children.push(new docx.Paragraph({ ...(block.role === "references" ? { style: "SourceReference" } : {}), children: [...(list?.ordered ? [new docx.TextRun({ text: `${list.number}. ` })] : []), ...runs(inline)], ...(list && !list.ordered ? { bullet: { level: Math.min(lists.length - 1, 3) } } : list ? { indent: { left: 360 * lists.length } } : {}), ...(quote ? { indent: { left: 360 } } : {}) }));
          index += 2;
          break;
        }
        case "hr":
          children.push(new docx.Paragraph({ border: { bottom: { style: docx.BorderStyle.SINGLE, size: 6, color: "C9D0DB" } }, spacing: { before: 120, after: 120 } }));
          break;
        case "fence":
        case "code_block":
          children.push(new docx.Paragraph({ children: token.content.replace(/\n$/, "").split("\n").map((line, at) => new docx.TextRun({ text: line, font: codeFont, size: 18, ...(at ? { break: 1 } : {}) })) }));
          break;
      }
    }
  }
  const heading = (size: number) => ({ run: { font, size, bold: true, color: "161B25" }, paragraph: { keepNext: true, spacing: { before: 220, after: 100 } } });
  const wordDocument = new docx.Document({
    creator: "RAQS",
    title: doc.title,
    styles: {
      default: {
        document: { run: { font, size: 22, color: "161B25" }, paragraph: { spacing: { after: 120, line: 320 } } },
        title: heading(40),
        heading1: heading(30),
        heading2: heading(27),
        heading3: heading(24),
        heading4: heading(22),
      },
      paragraphStyles: [{ id: "SourceReference", name: "Source reference", basedOn: "Normal", run: { font, size: 19 }, paragraph: { spacing: { after: 50, line: 250 } } }],
    },
    sections: [{
      properties: { page: { size: { width: 11906, height: 16838 }, margin: { top: 1020, bottom: 1020, left: 907, right: 907 } } },
      footers: { default: new docx.Footer({ children: [new docx.Paragraph({ alignment: docx.AlignmentType.RIGHT, children: [new docx.TextRun({ children: ["RAQS · ", docx.PageNumber.CURRENT, " / ", docx.PageNumber.TOTAL_PAGES], font, size: 16, color: "626D81" })] })] }) },
      children,
    }],
  });
  const blob = await docx.Packer.toBlob(wordDocument);
  save(blob, fileName(doc.title, "docx"));
}

/** Export, as a labeled menu: Markdown, PDF or Word. The document is built when one is chosen. */
export function ExportMenu({ build, className = "button secondary small" }: { build(options: ExportOptions): Promise<ExportDocument>; className?: string }) {
  const [open, setOpen] = useState(false);
  const lock = useRef(false);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<unknown>();
  const run = async (format: "md" | "pdf" | "docx") => {
    if (lock.current) return;
    lock.current = true;
    setBusy(format);
    setError(undefined);
    try {
      const doc = await build({ images: format !== "md" });
      if (format === "md") saveMarkdown(doc);
      else if (format === "pdf") printPdf(doc);
      else await saveDocx(doc);
      setOpen(false);
    } catch (failure) {
      setError(failure);
    } finally {
      lock.current = false;
      setBusy(undefined);
    }
  };
  return (
    // The menu stays open while a document is built and closes when it is saved; it can be closed at any time, and a
    // failure shows under the button either way.
    <div className="export-menu" onClick={(event) => event.stopPropagation()}>
      <MenuButton trigger={<><Icon name="download" size={13} /> {busy ? copy.exporting : copy.export}</>} triggerClass={className} triggerTitle={copy.menuHint}
        open={open} onOpenChange={setOpen}>
        <MenuItem keepOpen disabled={Boolean(busy)} onClick={() => void run("md")}>{copy.markdown}</MenuItem>
        <MenuItem keepOpen disabled={Boolean(busy)} onClick={() => void run("pdf")}>{copy.pdf}</MenuItem>
        <MenuItem keepOpen disabled={Boolean(busy)} onClick={() => void run("docx")}>{copy.word}</MenuItem>
      </MenuButton>
      <ErrorNote error={error} />
    </div>
  );
}
