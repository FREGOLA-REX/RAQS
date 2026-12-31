// A research Artifact's body (platform design §175): the report as a document with its sections, keyed by the facts it
// renders, so rendering it again is not a new version; the page lists a body's versions as the engine counts them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { reportContent, reportText, shownVersions } from "../src/agent/outputs.ts";

const report = {
  narrative: { verdict: "Five-day reversal loses after costs.", findings: ["Gross returns are positive.", "Costs take 6% a year."], limitations: ["Simulated data."], next_steps: ["Test on real data."] },
  runs: [{ purpose: "backtest", nominated: true, metrics: { net_return: -0.0433, sharpe: -2.25, max_drawdown: -0.0581 } }],
  acceptance: null,
  setup: { data: { simulated: true } },
};

test("the body is a document with its sections, each only when the report has something for it", () => {
  const text = reportText(report);
  assert.match(text, /^## Conclusion\n\nFive-day reversal loses after costs\.\n\n## Findings\n\n- Gross returns are positive\.\n- Costs take 6% a year\.\n\n## Measured\n\n/);
  assert.match(text, /net return -4\.33%, Sharpe -2\.25, maximum drawdown -5\.81%; not yet checked on the holdout\./);
  assert.match(text, /On simulated data: it shows the method, not a market result\.\n\n## Limitations\n\n- Simulated data\.\n\n## Next steps\n\n- Test on real data\.$/);
  const bare = reportText({ narrative: { verdict: "Nothing measured." } });
  assert.equal(bare, "## Conclusion\n\nNothing measured.", "no empty sections");
});

test("the content key is the facts, not their rendering", () => {
  assert.deepEqual(reportContent(report), reportContent(JSON.parse(JSON.stringify(report))));
  assert.notDeepEqual(reportContent(report), reportContent({ ...report, narrative: { ...report.narrative, verdict: "It holds after costs." } }));
  assert.ok(!JSON.stringify(reportContent(report)).includes("##"), "no formatting in the facts");
});

test("a body rendered again from the same facts is one version; new facts and edits are their own", () => {
  const output = (sha: string, content?: string) => ({ sha, tool: "output", ...(content ? { content } : {}) });
  const edit = (sha: string) => ({ sha, tool: "write" });
  assert.deepEqual(shownVersions([output("a"), output("b", "k1")]).map((v) => v.sha), ["b"], "a body from before keys takes its first key as it is");
  assert.deepEqual(shownVersions([output("b", "k1"), output("c", "k1"), output("d", "k2")]).map((v) => v.sha), ["d", "c"], "new facts are a new version");
  assert.deepEqual(shownVersions([output("b", "k1"), edit("e"), output("f", "k1")]).map((v) => v.sha), ["f", "e", "b"], "an edit in between keeps both");
});

test("a dataset is named in an Artifact's sources as every page names it, with its dates", async () => {
  const { evidenceLabel } = await import("../src/agent/outputs.ts");
  assert.equal(evidenceLabel({ label: "Dataset · synthetic-pit-research-market · 2022-01-03 to 2022-09-09", dataset: "data-1", source: { kind: "simulated", name: "synthetic-pit-research-market" }, first: "2022-01-03", last: "2022-09-09" }), "Dataset · Simulated market · daily · 2022-01-03 to 2022-09-09");
  assert.equal(evidenceLabel({ label: "Backtest run · five-day reversal", study: "study-1" }), "Backtest run · five-day reversal", "other handles keep their owner's label");
});

test("CX-RA-16 ReportSetup and Export localize membership semantics and consume engine setup.semantics without hardcoded monthly prose", async () => {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { report: reportCopy } = await import("../web/src/i18n/report.ts");
  const { catalogs } = await import("../web/src/i18n/words.ts");
  assert.equal(reportCopy.setup.definitions.membership, "Index membership");
  const reportCatalog = catalogs.find((c) => (c.en as { setup?: { definitions?: { membership?: string } } }).setup?.definitions?.membership === "Index membership");
  assert.ok(reportCatalog, "report i18n catalog registered");
  assert.equal((reportCatalog.zh as { setup: { definitions: { membership: string } } }).setup.definitions.membership, "指数成分与采样");

  // Verify ReportSetup.tsx and Export.tsx consume setup.semantics verbatim through measurementLabel()
  // with zero parallel hardcoded monthly-first-day prose.
  const reportSetupSrc = readFileSync(join(import.meta.dirname, "../web/src/pages/ReportSetup.tsx"), "utf8");
  const exportSrc = readFileSync(join(import.meta.dirname, "../web/src/ui/Export.tsx"), "utf8");
  assert.match(reportSetupSrc, /Object\.entries\(setup\.semantics \?\? \{\}\)/);
  assert.match(reportSetupSrc, /measurementLabel\(key\)/);
  assert.match(exportSrc, /Object\.entries\(report\.setup\?\.semantics \?\? \{\}\)/);
  assert.match(exportSrc, /measurementLabel\(key\)/);
  for (const [name, src] of [["ReportSetup.tsx", reportSetupSrc], ["Export.tsx", exportSrc]] as const) {
    assert.ok(!/first trading day of each month/i.test(src), `${name} must not hardcode monthly-first-day sampling`);
    assert.ok(!/monthly_first_trading_day/i.test(src), `${name} must not hardcode monthly_first_trading_day`);
  }
});

test("P1-C1-04 / UX-RA-C1-01 Export.tsx disciplineExportMarkdown covers all 3 multiple-testing states in EN & ZH with clean table spacing and zero raw enums", async () => {
  const { disciplineExportMarkdown } = await import("../web/src/ui/exportDiscipline.ts");
  const { ui } = await import("../web/src/i18n/ui.ts");
  const { catalogs } = await import("../web/src/i18n/words.ts");
  const uiCatalog = catalogs.find((c) => (c.en as { exportDoc?: { discipline?: string } }).exportDoc?.discipline === "Search and evaluation discipline");
  assert.ok(uiCatalog, "ui exportDoc i18n catalog registered");
  const enCopy = ui.exportDoc;
  const zhCopy = (uiCatalog.zh as { exportDoc: typeof ui.exportDoc }).exportDoc;

  const baseReport = {
    experiments: 24,
    budget: {
      used: 24,
      experiments: 30,
      runs: [
        { purpose: "backtest", status: "completed", count: 20 },
        { purpose: "backtest", status: "failed", count: 4 },
      ],
    },
    thread: { versions: [{ study_id: "s1", title: "v1", state: "completed", created: 1, experiments: 10 }, { study_id: "s2", title: "v2", state: "completed", created: 2, experiments: 24 }], position: 2, experiments_total: 34, changes: [] },
    trials: { thread: 10, project: 0, lineage: 0, factors: 0, total: 10 },
  };

  const cases = [
    {
      name: "measured_ok",
      selection: {
        pbo: 0.14,
        pbo_status: "conditional_estimate",
        purge_bars: 1,
        embargo_bars: 2,
        dsr: { probability: 0.92, trials_raw: 18, assumed_independent_trials: 18, trials_effective: 11.4, effective_trials_used: 11.4 },
        effective_trials: { status: "measured", n_raw: 18, n_eff: 11.4 },
        verdict: { status: "measured_ok" as const, claims_robustness: true, proof_required: false, reasons: [] },
        ledger_summary: { total_raw: 18, unique_candidates: 16, by_status: { completed: 16, below_threshold: 0, failed: 1, cancelled: 1, abandoned: 0, running: 0 } },
        cohort_size: 6,
      },
    },
    {
      name: "adverse",
      selection: {
        pbo: 0.68,
        pbo_status: "conditional_estimate",
        purge_bars: 5,
        embargo_bars: 2,
        dsr: { probability: 0.31, trials_raw: 24, assumed_independent_trials: 24, trials_effective: 14.2, effective_trials_used: 14.2 },
        effective_trials: { status: "measured", n_raw: 24, n_eff: 14.2 },
        verdict: { status: "adverse" as const, claims_robustness: false, proof_required: false, reasons: ["Purged CSCV probability of backtest overfitting is 68.0% (threshold < 50%)"] },
        ledger_summary: { total_raw: 24, unique_candidates: 20, by_status: { completed: 20, below_threshold: 1, failed: 2, cancelled: 1, abandoned: 0, running: 0 } },
        cohort_size: 8,
      },
    },
    {
      name: "uncomputable",
      selection: {
        pbo: null,
        pbo_status: "insufficient_bars_after_purge",
        purge_bars: 5,
        embargo_bars: 2,
        dsr: { probability: null, trials_raw: 6, assumed_independent_trials: 6, trials_effective: null, effective_trials_used: null },
        effective_trials: { status: "uncomputable", n_raw: 6, n_eff: null },
        verdict: { status: "uncomputable" as const, claims_robustness: false, proof_required: true, reasons: ["insufficient_bars_after_purge"] },
        ledger_summary: { total_raw: 6, unique_candidates: 5, by_status: { completed: 5, below_threshold: 0, failed: 1, cancelled: 0, abandoned: 0, running: 0 } },
        cohort_size: 2,
      },
    },
  ];

  const RAW_ENUMS = ["measured_ok", "adverse", "uncomputable", "conditional_estimate", "insufficient_bars_after_purge", "below_threshold"];

  for (const [locale, copyObj] of [["en", enCopy], ["zh", zhCopy]] as const) {
    for (const tc of cases) {
      const md = disciplineExportMarkdown({ ...baseReport, selection: tc.selection }, 6, copyObj);
      // 1) Table separation: budget.runs table last pipe line MUST be followed by \n\n (never glued text) and localized (DTS-R-UX-12).
      assert.ok(!/\|[ \t]+[^\n]/.test(md.replace(/\|[^\n]+\|/g, "|ROW|")), `${locale}/${tc.name}: markdown table glued to paragraph:\n${md}`);
      const expectedRunsRow = locale === "zh" ? /\| 策略回测 \| 失败 \| 4 \|\n\n/ : /\| Strategy backtest \| Failed \| 4 \|\n\n/;
      assert.match(md, expectedRunsRow, `${locale}/${tc.name}: missing blank line or localization after budget.runs table`);
      // 2) Localized verdict label & counts present.
      assert.ok(md.includes(copyObj.selectionStatus[tc.selection.verdict.status]), `${locale}/${tc.name}: missing localized status`);
      assert.ok(md.includes(copyObj.rawTrialsLabel), `${locale}/${tc.name}: missing rawTrialsLabel (even on uncomputable!)`);
      assert.ok(md.includes(copyObj.purgeEmbargoLabel), `${locale}/${tc.name}: missing purgeEmbargoLabel`);
      assert.ok(md.includes(copyObj.nonCompletedTrialsLabel), `${locale}/${tc.name}: missing nonCompletedTrialsLabel`);
      if (tc.name === "adverse") {
        assert.ok(md.includes(copyObj.selectionAdverseNote), `${locale}/adverse: missing adverse warning callout`);
      } else if (tc.name === "uncomputable") {
        assert.ok(md.includes(copyObj.selectionUncomputableNote), `${locale}/uncomputable: missing uncomputable proof-needed callout`);
        assert.ok(md.includes(copyObj.notEstimable), `${locale}/uncomputable: missing localized notEstimable`);
      } else {
        assert.ok(md.includes("11.4"), `${locale}/measured_ok: missing effective trials count`);
      }
      // 3) Zero raw snake_case enum leaks.
      for (const raw of RAW_ENUMS) {
        assert.ok(!md.includes(raw), `${locale}/${tc.name}: leaked raw enum ${raw}`);
      }
    }
  }
});

test("ARCH-RC1-02b researchReading localizes engine multiple-testing verdict reasons cleanly in EN and ZH", async () => {
  const { localizeResearchReason } = await import("../web/src/strategies/researchReading.ts");
  const { report: reportCopy } = await import("../web/src/i18n/report.ts");
  const { catalogs } = await import("../web/src/i18n/words.ts");
  const reportCatalog = catalogs.find((c) => (c.en as { research?: { versionInUse?: string } }).research?.versionInUse === "the version in use");
  assert.ok(reportCatalog, "report research catalog registered");
  const zhMt = (reportCatalog.zh as { research: { mtReasons: typeof reportCopy.research.mtReasons } }).research.mtReasons;

  const pboRaw = "Purged CSCV probability of backtest overfitting is 68.0% (threshold < 50%)";
  const dsrRaw = "Untruncated deflated Sharpe probability is 31.0% (threshold >= 75% across 14.2 effective / 24 raw trials)";
  const genRaw = "Multiple-testing diagnostics flagged elevated overfitting or selection-luck risk";

  assert.match(localizeResearchReason(pboRaw, reportCopy.research.mtReasons), /68\.0%.*50%/);
  assert.match(localizeResearchReason(dsrRaw, reportCopy.research.mtReasons), /31\.0%.*75%.*14\.2.*24/);
  assert.match(localizeResearchReason(genRaw, reportCopy.research.mtReasons), /Multiple-testing diagnostics/);

  const zhPbo = localizeResearchReason(pboRaw, zhMt);
  const zhDsr = localizeResearchReason(dsrRaw, zhMt);
  const zhGen = localizeResearchReason(genRaw, zhMt);
  assert.ok(zhPbo.includes("68.0%") && zhPbo.includes("50%") && !/Purged CSCV/i.test(zhPbo), `ZH PBO reason leaked English: ${zhPbo}`);
  assert.ok(zhDsr.includes("31.0%") && zhDsr.includes("14.2") && zhDsr.includes("24") && !/Untruncated/i.test(zhDsr), `ZH DSR reason leaked English: ${zhDsr}`);
  assert.ok(zhGen.includes("多重检验") && !/Multiple-testing/i.test(zhGen), `ZH generic reason leaked English: ${zhGen}`);
});
