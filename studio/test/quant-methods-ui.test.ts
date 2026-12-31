// Tests for Studio Full-Stack quant methods UI/Export mapper, bilingual zero-raw-code
// compliance, CX-RA-16 screen == export parity, collapsed technical drawer, and PIT omission disclosure.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { report as reportCopy } from "../web/src/i18n/report.ts";
import { catalogs } from "../web/src/i18n/words.ts";
import {
  localizeCompositionMethod,
  localizeFactorName,
  localizePortfolioMethod,
  localizeQuantStatus,
  localizeRiskModel,
  pitOmissionDisclosure,
  quantMethodExportMarkdown,
  quantMethodView,
  selectSetupQuantRun,
  type PortfolioMethodSummary,
  type RiskModelSummary,
} from "../web/src/ui/quantMethods.ts";

const RAW_LEAK_PATTERNS = [
  /\bstructural_multifactor\b/,
  /\bblack_litterman\b/,
  /\bdynamic_mpo\b/,
  /\brobust_mvo\b/,
  /\bicir_net_cost\b/,
  /\bblocked_non_pit_industry\b/,
  /\bomitted_non_pit\b/,
  /\bnonlinear_size\b/,
  /\bresidual_volatility\b/,
  /\bshare_turnover\b/,
  /\bdollar_volume\b/,
  /\bexact_sqrt_adv_p15\b/,
  /\bexact_quadratic_p30\b/,
  /\bgp_quadratic_surrogate\b/,
  /\bACTIVE\b/,
  /\bWATCH\b/,
  /\bDE_WEIGHTED\b/,
  /\bBLOCKED_HALTED\b/,
  /\bRETIRED\b/,
];

function getBothLocales() {
  const catalog = catalogs.find(
    (entry) =>
      (entry.en as { page?: { quantMethods?: { sectionTitle?: string } } }).page?.quantMethods
        ?.sectionTitle === "Risk model and portfolio construction",
  );
  assert.ok(catalog, "report quantMethods i18n catalog registered");
  const enPage = catalog.en as unknown as {
    page: typeof reportCopy.page;
    joins: typeof reportCopy.joins;
  };
  const zhPage = catalog.zh as unknown as {
    page: typeof reportCopy.page;
    joins: typeof reportCopy.joins;
  };
  return [
    ["en", enPage.page.quantMethods, enPage.page.styles, enPage.page.parts, enPage.joins.listComma, ["Measure", "Recorded value"] as [string, string]],
    ["zh", zhPage.page.quantMethods, zhPage.page.styles, zhPage.page.parts, zhPage.joins.listComma, ["指标", "记录值"] as [string, string]],
  ] as const;
}

test("C3 §5.3 quantMethods localizes every shipped C3-P0a/b/c enum cleanly in EN and ZH with zero raw snake_case or ALL_CAPS leaks", () => {
  const risk: RiskModelSummary = {
    kind: "structural_multifactor",
    active_factors: ["market", "size", "nonlinear_size", "beta", "momentum", "residual_volatility", "liquidity"],
    omitted_styles: ["value", "growth", "profitability", "leverage", "industry"],
    pit_degraded: true,
    era_applied: true,
    era_bias_ratios: [0.91, 1.24],
    vra_factor: 1.18,
    vra_specific: 1.02,
    industry_status: "blocked_non_pit_industry",
    liquidity_basis: "share_turnover",
  };

  const portfolios: PortfolioMethodSummary[] = [
    { kind: "erc", enb: 8.4, max_rc_gap: 0.004 },
    { kind: "hrp", enb: 7.9, projection_l1_shift: 0.031 },
    { kind: "herc", enb: 8.1, projection_l1_shift: 0.025 },
    { kind: "black_litterman", bl_confidence: 0.6 },
    { kind: "dynamic_mpo", mpo_horizon: 5, impact_cone_mode: "exact_sqrt_adv_p15" },
    { kind: "robust_mvo", robust_kappa: 1.5 },
  ];

  for (const [locale, qCopy, sCopy, pCopy, sep, headers] of getBothLocales()) {
    assert.ok(localizeCompositionMethod("icir_net_cost", qCopy).length > 0);
    assert.ok(!/icir_net_cost/.test(localizeCompositionMethod("icir_net_cost", qCopy)));
    assert.ok(!/industry:/.test(localizeFactorName("industry:Banks", sCopy)));
    assert.ok(!/exact_quadratic_p30/.test(localizeQuantStatus("exact_quadratic_p30", qCopy)));
    assert.ok(!/gp_quadratic_surrogate/.test(localizeQuantStatus("gp_quadratic_surrogate", qCopy)));
    assert.ok(!/dollar_volume/.test(localizeQuantStatus("dollar_volume", qCopy)));
    // C3V2-09: consistent Chinese Beta translation across parts & styles, proper Chinese enumeration comma "、",
    // and zero "lookahead"/"前瞻" semantic clash in zero-lookahead PIT reports.
    assert.equal(pCopy.beta, sCopy.beta, `${locale}: parts.beta and styles.beta must match`);
    if (locale === "zh") {
      assert.equal(sep, "、");
      assert.equal(qCopy.mpoHorizonLabel, "多期规划窗口");
      assert.ok(!qCopy.mpoHorizonLabel.includes("前瞻"));
    } else {
      assert.equal(sep, ", ");
      assert.equal(qCopy.mpoHorizonLabel, "Multi-period planning horizon");
      assert.ok(!/lookahead/i.test(qCopy.mpoHorizonLabel));
    }

    for (const portfolio of portfolios) {
      const view = quantMethodView(risk, portfolio, qCopy, sCopy, sep);
      assert.ok(view, `${locale}/${portfolio.kind}: expected view`);
      assert.ok(view.headline.length >= 3, `${locale}/${portfolio.kind}: expected headline items`);
      assert.ok(view.pitDisclosure, `${locale}/${portfolio.kind}: expected explicit PIT disclosure`);
      assert.ok(view.technical.length >= 4, `${locale}/${portfolio.kind}: expected technical drawer diagnostics`);

      const md = quantMethodExportMarkdown(risk, portfolio, headers, qCopy, sCopy, sep);
      assert.ok(md.includes(view.title), `${locale}/${portfolio.kind}: export missing title`);
      assert.ok(md.includes(view.pitDisclosure), `${locale}/${portfolio.kind}: export missing PIT disclosure`);
      for (const [k, v] of [...view.headline, ...view.technical]) {
        assert.ok(md.includes(k), `${locale}/${portfolio.kind}: export missing key ${k}`);
        assert.ok(md.includes(v), `${locale}/${portfolio.kind}: export missing value ${v}`);
      }
      const combined = [
        view.title,
        view.pitDisclosure,
        view.technicalTitle,
        ...view.headline.flat(),
        ...view.technical.flat(),
        md,
      ].join("\n");
      for (const pat of RAW_LEAK_PATTERNS) {
        assert.ok(!pat.test(combined), `${locale}/${portfolio.kind} leaked raw enum matching ${pat}:\n${combined}`);
      }
    }
  }
});

test("C3 §5.3 CX-RA-16 ReportSetup.tsx and Export.tsx share quantMethods mapper and keep legacy runs null", () => {
  assert.equal(quantMethodView(null, null), null);
  assert.equal(quantMethodExportMarkdown(null, null, ["Measure", "Recorded value"]), "");

  const setupSrc = readFileSync(join(import.meta.dirname, "../web/src/pages/ReportSetup.tsx"), "utf8");
  const exportSrc = readFileSync(join(import.meta.dirname, "../web/src/ui/Export.tsx"), "utf8");
  const reportSrc = readFileSync(join(import.meta.dirname, "../web/src/pages/Report.tsx"), "utf8");
  const cssSrc = readFileSync(join(import.meta.dirname, "../web/src/pages/report-document.css"), "utf8");

  assert.match(setupSrc, /quantMethodView\(/);
  assert.match(setupSrc, /quantTechnical:\s*false/, "technical diagnostics drawer must be collapsed by default");
  assert.match(exportSrc, /quantMethodExportMarkdown\(/);
  assert.match(exportSrc, /selectSetupQuantRun\(/);
  assert.match(exportSrc, /pitOmissionDisclosure\(/);
  assert.match(reportSrc, /selectSetupQuantRun\(/);
  assert.match(reportSrc, /pitOmissionDisclosure\(/);
  assert.match(cssSrc, /\.report-quant-grid/);

  // C3V2-08: multi-strategy unnominated study (no account-bearing featured run) still selects the same C3 run on screen & export
  const multiUnnominated = [
    { run_id: "run-1", account: undefined, risk_model_summary: null, portfolio_method_summary: null },
    { run_id: "run-2", account: undefined, risk_model_summary: { kind: "structural_multifactor", omitted_styles: ["value", "industry"], pit_degraded: true }, portfolio_method_summary: { kind: "erc" } },
    { run_id: "run-3", account: undefined, risk_model_summary: { kind: "ledoit_wolf" }, portfolio_method_summary: { kind: "hrp" } },
  ];
  const pickedScreen = selectSetupQuantRun(multiUnnominated, undefined);
  const pickedExport = selectSetupQuantRun(multiUnnominated);
  assert.equal(pickedScreen?.run_id, "run-2");
  assert.equal(pickedExport?.run_id, "run-2");

  // C3V2-08: pitOmissionDisclosure matches across Setup, Attribution, and Export in both EN & ZH
  for (const [locale, qCopy, sCopy, _pCopy, sep] of getBothLocales()) {
    const disc = pitOmissionDisclosure(["value", "industry"], false, qCopy, sCopy, sep);
    assert.ok(disc, `${locale}: expected PIT omission disclosure`);
    if (locale === "zh") {
      assert.ok(disc.includes("价值、行业"), `ZH disclosure must use 、 separator: ${disc}`);
    } else {
      assert.ok(disc.includes("Value, Industry"), `EN disclosure must use ', ' separator: ${disc}`);
    }
    assert.equal(pitOmissionDisclosure([], false, qCopy, sCopy, sep), null);
  }

  // Scope guard: out-of-scope C3-P1 methods must NOT appear in shipped UI dictionaries
  const i18nSrc = readFileSync(join(import.meta.dirname, "../web/src/i18n/report.ts"), "utf8");
  assert.ok(!/\bfactor_risk_parity\b/.test(i18nSrc), "Out-of-scope C3-P1 factor_risk_parity must not be advertised");
  assert.ok(!/\bregime_conditional\b/.test(i18nSrc), "Out-of-scope C3-P1 regime_conditional must not be advertised");
  assert.equal(localizeRiskModel("structural_multifactor"), "Structural Multi-Factor Risk Model");
  assert.equal(localizePortfolioMethod("erc"), "Equal Risk Contribution");
});
