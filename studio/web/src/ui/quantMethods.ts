// Single-source semantic mapper for risk model and portfolio construction summaries
// shared by Report.tsx, ReportSetup.tsx, Export.tsx, and unit tests (CX-RA-16).
// Pure TypeScript with zero JSX dependency so screen and exported Markdown never diverge.

import { report as reportCatalog } from "../i18n/report.ts";
import { number, percent } from "./numbers.ts";

export type QuantMethodsCopy = typeof reportCatalog.page.quantMethods;
export type QuantStylesCopy = typeof reportCatalog.page.styles;

export type RiskModelSummary = {
  kind: string;
  active_factors?: string[];
  omitted_styles?: string[];
  pit_degraded?: boolean;
  era_applied?: boolean;
  vra_factor?: number | null;
  vra_specific?: number | null;
  era_bias_ratios?: number[];
  industry_status?: string | null;
  liquidity_basis?: string | null;
};

export type PortfolioMethodSummary = {
  kind: string;
  enb?: number | null;
  max_rc_gap?: number | null;
  mpo_horizon?: number | null;
  impact_cone_mode?: string | null;
  projection_l1_shift?: number | null;
  bl_confidence?: number | null;
  robust_kappa?: number | null;
};

export type QuantMethodView = {
  title: string;
  headline: [string, string][];
  pitDisclosure: string | null;
  technicalTitle: string;
  technical: [string, string][];
};

const humanizeFallback = (raw: string): string => {
  const cleaned = raw.replace(/^industry:/i, "").replace(/[_-]+/g, " ").trim();
  if (!cleaned) return "—";
  return cleaned[0]!.toUpperCase() + cleaned.slice(1).toLowerCase();
};

export function localizeFactorName(
  key: string,
  styles: QuantStylesCopy = reportCatalog.page.styles,
): string {
  if (key.startsWith("industry:")) {
    const label = key.slice("industry:".length).trim();
    const indLabel = Object.hasOwn(styles, "industry") ? styles.industry! : "Industry";
    return label ? `${indLabel} · ${label}` : indLabel;
  }
  if (Object.hasOwn(styles, key)) return styles[key]!;
  return humanizeFallback(key);
}

export function localizeRiskModel(
  kind: string,
  c: QuantMethodsCopy = reportCatalog.page.quantMethods,
): string {
  return Object.hasOwn(c.riskModels, kind) ? c.riskModels[kind]! : humanizeFallback(kind);
}

export function localizePortfolioMethod(
  kind: string,
  c: QuantMethodsCopy = reportCatalog.page.quantMethods,
): string {
  return Object.hasOwn(c.portfolioMethods, kind) ? c.portfolioMethods[kind]! : humanizeFallback(kind);
}

export function localizeCompositionMethod(
  kind: string,
  c: QuantMethodsCopy = reportCatalog.page.quantMethods,
): string {
  return Object.hasOwn(c.compositionMethods, kind) ? c.compositionMethods[kind]! : humanizeFallback(kind);
}

export function localizeQuantStatus(
  status: string,
  c: QuantMethodsCopy = reportCatalog.page.quantMethods,
): string {
  return Object.hasOwn(c.statuses, status) ? c.statuses[status]! : humanizeFallback(status);
}

export type QuantRunCandidate = {
  account?: unknown;
  risk_model_summary?: RiskModelSummary | null;
  portfolio_method_summary?: PortfolioMethodSummary | null;
};

/** Single-source run selector for Setup quant-method cards and Markdown/DOCX/PDF export (CX-RA-16).
 * Prefers an explicitly featured/account-bearing C3 run, and falls back to the first C3 run when a
 * multi-strategy study has no nominated/featured run so screen and export never diverge. */
export function selectSetupQuantRun<T extends QuantRunCandidate>(
  runs: readonly T[] | undefined,
  preferred?: T | null,
): T | undefined {
  if (preferred && (preferred.risk_model_summary || preferred.portfolio_method_summary)) {
    return preferred;
  }
  if (!runs?.length) return undefined;
  const withAccount = runs.find((run) => run.account);
  if (withAccount && (withAccount.risk_model_summary || withAccount.portfolio_method_summary)) {
    return withAccount;
  }
  return runs.find((run) => run.risk_model_summary || run.portfolio_method_summary) ?? withAccount;
}

/** Single-source PIT omission disclosure shared by Setup quant cards, return-source attribution, and Export (CX-RA-16). */
export function pitOmissionDisclosure(
  omittedStyles: readonly string[] | null | undefined,
  pitDegraded = false,
  c: QuantMethodsCopy = reportCatalog.page.quantMethods,
  styles: QuantStylesCopy = reportCatalog.page.styles,
  listSeparator: string = reportCatalog.joins.listComma,
): string | null {
  if (omittedStyles?.length) {
    const omittedText = omittedStyles.map((s) => localizeFactorName(s, styles)).join(listSeparator);
    return c.pitDisclosure(omittedText);
  }
  if (pitDegraded) {
    return c.pitDegradedGeneric;
  }
  return null;
}

export function quantMethodView(
  risk: RiskModelSummary | null | undefined,
  portfolio: PortfolioMethodSummary | null | undefined,
  c: QuantMethodsCopy = reportCatalog.page.quantMethods,
  styles: QuantStylesCopy = reportCatalog.page.styles,
  listSeparator: string = reportCatalog.joins.listComma,
): QuantMethodView | null {
  if (!risk && !portfolio) return null;

  const headline: [string, string][] = [];
  if (risk?.kind) {
    headline.push([c.riskModelLabel, localizeRiskModel(risk.kind, c)]);
  }
  if (portfolio?.kind) {
    headline.push([c.portfolioMethodLabel, localizePortfolioMethod(portfolio.kind, c)]);
  }
  if (typeof portfolio?.enb === "number" && Number.isFinite(portfolio.enb) && portfolio.enb > 0) {
    headline.push([c.effectiveBetsLabel, number(portfolio.enb, 1)]);
  }
  if (typeof portfolio?.mpo_horizon === "number" && Number.isFinite(portfolio.mpo_horizon)) {
    headline.push([c.mpoHorizonLabel, c.mpoHorizonValue(portfolio.mpo_horizon)]);
  }
  if (risk?.active_factors?.length) {
    // Summarize non-industry style factors cleanly (industry blocks collapsed into a single Industry entry)
    const seen = new Set<string>();
    const labels: string[] = [];
    for (const raw of risk.active_factors) {
      const normalized = raw.startsWith("industry:") ? "industry" : raw;
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      labels.push(localizeFactorName(normalized, styles));
    }
    if (labels.length) {
      headline.push([c.activeFactorsLabel, labels.join(listSeparator)]);
    }
  }

  const pitDisclosure = pitOmissionDisclosure(risk?.omitted_styles, Boolean(risk?.pit_degraded), c, styles, listSeparator);

  const technical: [string, string][] = [];
  if (risk) {
    if (risk.era_applied) {
      technical.push([c.eraLabel, c.eraAppliedYes]);
    }
    if (risk.era_bias_ratios?.length) {
      const finiteRatios = risk.era_bias_ratios.filter((v) => Number.isFinite(v));
      if (finiteRatios.length) {
        const lo = Math.min(...finiteRatios);
        const hi = Math.max(...finiteRatios);
        technical.push([c.eraBiasRangeLabel, `${number(lo, 2)}–${number(hi, 2)}`]);
      }
    }
    if (typeof risk.vra_factor === "number" && Number.isFinite(risk.vra_factor)) {
      technical.push([c.vraFactorLabel, `${number(risk.vra_factor, 2)}×`]);
    }
    if (typeof risk.vra_specific === "number" && Number.isFinite(risk.vra_specific)) {
      technical.push([c.vraSpecificLabel, `${number(risk.vra_specific, 2)}×`]);
    }
    if (risk.liquidity_basis) {
      technical.push([c.liquidityBasisLabel, localizeQuantStatus(risk.liquidity_basis, c)]);
    }
    if (risk.industry_status) {
      technical.push([c.industryStatusLabel, localizeQuantStatus(risk.industry_status, c)]);
    }
  }
  if (portfolio) {
    if (typeof portfolio.max_rc_gap === "number" && Number.isFinite(portfolio.max_rc_gap)) {
      technical.push([c.maxRcGapLabel, percent(portfolio.max_rc_gap, 2)]);
    }
    if (typeof portfolio.projection_l1_shift === "number" && Number.isFinite(portfolio.projection_l1_shift)) {
      technical.push([c.projectionShiftLabel, percent(portfolio.projection_l1_shift, 2)]);
    }
    if (portfolio.impact_cone_mode) {
      technical.push([c.impactConeLabel, localizeQuantStatus(portfolio.impact_cone_mode, c)]);
    }
    if (typeof portfolio.bl_confidence === "number" && Number.isFinite(portfolio.bl_confidence)) {
      technical.push([c.blConfidenceLabel, percent(portfolio.bl_confidence, 0)]);
    }
    if (typeof portfolio.robust_kappa === "number" && Number.isFinite(portfolio.robust_kappa)) {
      technical.push([c.robustKappaLabel, number(portfolio.robust_kappa, 2)]);
    }
  }

  return {
    title: c.sectionTitle,
    headline,
    pitDisclosure,
    technicalTitle: c.technicalDrawer,
    technical,
  };
}

const escapeCell = (text: string) => text.replace(/([\\|`*_\[\]<>])/g, "\\$1").replace(/\r?\n/g, " ");
const mdTable = (headers: [string, string], rows: [string, string][]) =>
  `| ${escapeCell(headers[0])} | ${escapeCell(headers[1])} |\n| --- | --- |\n${rows
    .map(([k, v]) => `| ${escapeCell(k)} | ${escapeCell(v)} |`)
    .join("\n")}`;

export function quantMethodExportMarkdown(
  risk: RiskModelSummary | null | undefined,
  portfolio: PortfolioMethodSummary | null | undefined,
  headers: [string, string],
  c: QuantMethodsCopy = reportCatalog.page.quantMethods,
  styles: QuantStylesCopy = reportCatalog.page.styles,
  listSeparator: string = reportCatalog.joins.listComma,
): string {
  const view = quantMethodView(risk, portfolio, c, styles, listSeparator);
  if (!view) return "";
  const parts: string[] = [`### ${view.title}`];
  if (view.headline.length) {
    parts.push(mdTable(headers, view.headline));
  }
  if (view.pitDisclosure) {
    parts.push(`> ${view.pitDisclosure}`);
  }
  if (view.technical.length) {
    parts.push(`#### ${view.technicalTitle}\n\n${mdTable(headers, view.technical)}`);
  }
  return parts.join("\n\n");
}
