// Pure Markdown renderer for the Search & Evaluation Discipline section of exported research reports
// (shared by Export.tsx and unit tests so UI & export stay single-source with zero JSX dependency).

import { ui } from "../i18n/ui.ts";
import { wave3 } from "../i18n/wave3.ts";
import { number, probability } from "./numbers.ts";

export type DelistingSettlementsPayload =
  | readonly Record<string, unknown>[]
  | { count?: number; total_cash?: number; events?: readonly Record<string, unknown>[] }
  | null
  | undefined;

/** Normalize Python list[dict] or legacy { count, events } delisting_settlements payloads (W3-Q-P0-06). */
export function delistingSettlementCount(value: DelistingSettlementsPayload): number {
  if (!value) return 0;
  if (Array.isArray(value)) return value.length;
  const obj = value as { count?: number; events?: readonly unknown[] };
  if (typeof obj.count === "number" && Number.isFinite(obj.count)) return obj.count;
  if (Array.isArray(obj.events)) return obj.events.length;
  return 0;
}

export type ExportDisciplineCopy = typeof ui.exportDoc;

export type ExportDisciplineReport = {
  experiments: number;
  budget?: { experiments: number; used: number; runs?: { purpose: string; status: string; count: number }[] };
  thread?: { versions: readonly unknown[]; experiments_total: number };
  trials?: Record<string, number>;
  holdout_budget?: {
    m_holdout: number;
    m_max: number;
    remaining?: number;
    search_contaminated?: boolean;
    exhausted?: boolean;
  } | null;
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
    verdict?: {
      status: "measured_ok" | "adverse" | "uncomputable";
      claims_robustness?: boolean;
      proof_required?: boolean;
      reasons?: string[];
    } | null;
    ledger_summary?: {
      total_raw: number;
      unique_candidates: number;
      by_status: {
        completed: number;
        below_threshold: number;
        failed: number;
        cancelled: number;
        abandoned: number;
        running: number;
      };
    } | null;
    cohort_size: number;
  } | null;
};

const cell = (text: string) => text.replace(/([\\|`*_\[\]<>])/g, "\\$1").replace(/\r?\n/g, " ");
const table = (headers: string[], rows: string[][]) =>
  `| ${headers.map(cell).join(" | ")} |\n| ${headers.map(() => "---").join(" | ")} |\n${rows.map((row) => `| ${row.map(cell).join(" | ")} |`).join("\n")}`;

const localizeEnum = (raw: string, map?: Record<string, string>): string => {
  const key = raw.trim().toLowerCase();
  if (map && Object.hasOwn(map, key)) return map[key]!;
  return raw.replace(/_/g, " ");
};

export function disciplineExportMarkdown(
  report: ExportDisciplineReport,
  strategyCount: number,
  c: ExportDisciplineCopy = ui.exportDoc,
): string {
  const parts: string[] = [
    `## ${c.discipline}`,
    `${report.budget ? c.experimentsUsed(report.budget.used, report.budget.experiments) : c.experimentsRecorded(report.experiments)}${strategyCount ? c.backtestsRepresented(strategyCount) : c.noBacktest}`,
  ];
  if (report.budget?.runs?.length) {
    parts.push(
      table(
        [c.experimentPurpose, c.state, c.count],
        report.budget.runs.map((row) => [
          localizeEnum(row.purpose, c.purposeLabels),
          localizeEnum(row.status, c.statusLabels),
          String(row.count),
        ]),
      ),
    );
  }
  if (report.thread) {
    parts.push(c.acrossVersions(report.thread.experiments_total, report.thread.versions.length).trim());
  }
  if (report.trials) {
    parts.push(
      table(
        [c.earlierTrialScope, c.recordedCount],
        Object.entries(report.trials).map(([key, value]) => [localizeEnum(key, c.trialScopeLabels), number(value, 0)]),
      ),
    );
  }
  const sel = report.selection;
  if (sel) {
    const mtStatus = sel.verdict?.status ?? null;
    const rawCount = sel.effective_trials?.n_raw ?? sel.dsr?.trials_raw ?? sel.ledger_summary?.total_raw ?? null;
    const effCount = sel.effective_trials?.n_eff ?? sel.dsr?.trials_effective ?? null;
    const byStatus = sel.ledger_summary?.by_status;
    const nonCompleted = byStatus
      ? byStatus.failed + byStatus.cancelled + byStatus.abandoned + byStatus.below_threshold
      : 0;
    const rows: [string, string][] = [];
    if (mtStatus) rows.push([c.selectionVerdictLabel, c.selectionStatus[mtStatus]]);
    rows.push([c.candidatesCompared, String(sel.cohort_size)]);
    if (rawCount != null) rows.push([c.rawTrialsLabel, number(rawCount, 0)]);
    if (effCount != null) rows.push([c.effectiveTrialsLabel, effCount.toFixed(1)]);
    if (nonCompleted > 0) rows.push([c.nonCompletedTrialsLabel, number(nonCompleted, 0)]);
    if (sel.purge_bars != null) rows.push([c.purgeEmbargoLabel, c.purgeEmbargoValue(sel.purge_bars, sel.embargo_bars ?? 0)]);
    rows.push([c.pbo, sel.pbo == null ? c.notEstimable : probability(sel.pbo)]);
    rows.push([c.deflatedSharpe, sel.dsr?.probability == null ? c.notEstimable : probability(sel.dsr.probability)]);
    const nEffAct = sel.n_eff_active ?? sel.dsr?.n_eff_active ?? null;
    const dsrAct = sel.dsr_active ?? sel.dsr?.dsr_active ?? null;
    if (nEffAct != null || dsrAct != null) {
      rows.push([
        wave3.report.activeSelectionLabel,
        wave3.report.activeEffectiveTrials(
          nEffAct != null ? nEffAct.toFixed(1) : "—",
          dsrAct != null ? probability(dsrAct) : c.notEstimable,
        ),
      ]);
    }
    parts.push(table([c.selectionMeasure, c.recordedValue], rows));
    if (mtStatus === "adverse") parts.push(`> **${c.selectionStatus.adverse}:** ${c.selectionAdverseNote}`);
    else if (mtStatus === "uncomputable") parts.push(`> **${c.selectionStatus.uncomputable}:** ${c.selectionUncomputableNote}`);
  }
  if (report.holdout_budget) {
    parts.push(
      wave3.report.holdoutBudgetLine(
        report.holdout_budget.m_holdout,
        report.holdout_budget.m_max,
        Boolean(report.holdout_budget.search_contaminated),
      ),
    );
  }
  const warningItems = (report as { stage_d_warning_items?: { code: string; [k: string]: unknown }[]; stage_d_warnings?: string[] }).stage_d_warning_items;
  const warningTexts = warningItems?.length
    ? warningItems.map((it) => wave3.report.formatStudyWarning(it))
    : ((report as { stage_d_warnings?: string[] }).stage_d_warnings ?? []).map((w) => wave3.report.formatStudyWarning(w));
  if (warningTexts.length) {
    parts.push(`> **${wave3.report.windowWarningsHeading}:** ${warningTexts.join(" · ")}`);
  }
  return parts.join("\n\n");
}
