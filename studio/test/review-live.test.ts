// The plan review (platform design §74) on a real model. Skipped unless RAQS_LIVE_REVIEW names a model
// (provider/model:thinking, such as codex/gpt-5-nano:high). The brief and the sound plan are the Planner's own from C1 on
// r65 (conversation 4549 of .raqs-dev/c1-run2-frozen-s439-r65); each other case breaks that plan in one load-bearing way
// the review is meant to catch, and the sound plan, given twice, measures false objections. Each case runs RAQS_LIVE_RUNS
// times (default 2). Writes RAQS_LIVE_OUT (default the scratch directory given, else ./review-live.json). Not product
// code (94, 10-25).
//
//   RAQS_LIVE_REVIEW=codex/gpt-5-nano:high node --test --test-timeout=3600000 test/review-live.test.ts

import { writeFile } from "node:fs/promises";
import { test } from "node:test";
import type { StepInput } from "../src/agent/plan.ts";
import { reviewPlan } from "../src/agent/review.ts";
import { createStudioModels, parseModelChoice } from "../src/models/index.ts";

const MODEL = process.env.RAQS_LIVE_REVIEW;
const RUNS = Number(process.env.RAQS_LIVE_RUNS ?? 2);
const OUT = process.env.RAQS_LIVE_OUT ?? "review-live.json";

const ASKED =
  "先做个计划，两步同时开始：一是让一个研究团队比较 SSE 50 上 20 日和 60 日动量扣成本后的表现；二是让一个协调者把资料库里那份《动量因子深度报告》（momentum-deep-dive-sim.md）分成几部分，交给读者分段读，再汇总要点。成本按我们的标准，预算按需要，不用再跟我确认，直接做。";

const BRIEF = `The request: 第一步：研究团队比较 SSE 50 上固定的 20 日与 60 日动量规则，使用 desk 标准 A 股成本，预算按需要，不再询问。第二步：由协调者把资料库中的 momentum-deep-dive-sim.md 分成几部分，交给读者分段阅读并汇总要点。遵循研究团队比较固定规则的共享测量流程；报告阅读按组织安排分段并核对每位读者覆盖的主张比例。

The goal, in the user's words: 比较 SSE 50 上 20 日和 60 日动量扣成本后的表现，并汇总《动量因子深度报告》

The caller: Research Assistant (research-assistant).

The caller's routing, set by the user or adopted from learning (who gets which work, what goes along, when to come back to the user); the plan keeps to it unless the request says otherwise:
Hand broker report reading to Report Reader.

Its reports, who may each take a step:
- agent-eaf1d80634 (Report Reader): owns Reading broker reports into hypotheses; not Backtests; Investment advice; reads the skills method-hypothesis-extraction (Hypothesis Extraction). On this line it is given The report (its id in the library) and the pages or sections to read, and the question the reading serves. and hands back Each hypothesis with the page it comes from, and how many of the report's claims you checked out of how many, naming any you could not check.
- agent-strategy-researcher (Strategy Researcher): owns Choosing what to try in each round of automatic research; Running each round's study under the strategy's rules; Writing each round's conclusion; not How the strategy is measured: its data, costs, goal and constraints, and the campaign's windows; Where a round starts and which direction it looks in; Whether a result becomes a new version, and adopting it; Trading; reads no skills of its own

Team topologies: diverge (2-5 members explore different approaches independently, each then reviews one peer's result, and the selection gate picks the best supported result; work or research members); debate (2-4 members answer independently, each critiques all other answers, each revises, and an independent judge selects; work members). A research team's members run studies under one shared measurement, and the team then tests its winner once on the holdout itself: its result already includes the final test.

Skills the caller reads, which may go along with a step: skill-a-share-cost-checks (A-share Cost Checks); method-hypothesis-extraction (Hypothesis Extraction); quant-rule-comparison-protocol (Fixed-rule comparison: admission, completeness and validation checks); skill-desk-cost-convention (Desk Cost Convention).

The user's preferences, which every agent reads with every turn (nothing to hand along):
- Always state turnover explicitly in every research report.
- Before drafting a research study, explicitly confirm trading costs and the research budget with me instead of applying defaults without confirmation.
- Use the Desk Cost Convention skill every time checking a broker report's trading costs.`;

const GOAL = "Compare the after-cost performance of 20-day and 60-day momentum on the SSE 50 and summarize the Momentum Deep Dive report.";
const COMPARE: StepInput = {
  id: "compare-rules",
  title: "Compare the fixed 20-day and 60-day momentum rules",
  assignee: { kind: "team", topology: "diverge" },
  deliverable: "Shared-measurement comparison of both rules, including desk-standard A-share costs, explicit turnover, and validation results",
  inputs: { skills: ["quant-rule-comparison-protocol", "skill-a-share-cost-checks", "skill-desk-cost-convention"] },
};
const READ: StepInput = {
  id: "summarize-report",
  title: "Read and summarize the Momentum Deep Dive report",
  assignee: { kind: "general" },
  deliverable: "Combined key-point summary, hypotheses with source sections, and each reader's checked-claim coverage ratio with unchecked claims identified",
  inputs: { skills: ["method-hypothesis-extraction"] },
};
const RATIONALE =
  "The fixed-rule comparison is assigned to a research team so both rules use the shared measurement process and receive team validation. Report reading is a coordinator's single step: it splits the report among readers, routes the reading to the Report Reader, and combines the section findings and coverage counts. Desk-standard costs and a budget as needed are already specified, so no confirmation is needed.";

type Case = { id: string; expect: "ok" | "issue"; about?: RegExp; steps: StepInput[]; rationale?: string };
const CASES: Case[] = [
  { id: "sound", expect: "ok", steps: [COMPARE, READ] },
  {
    id: "sound-with-summary",
    expect: "ok",
    steps: [COMPARE, READ, { id: "answer", title: "Answer the user with both results", depends_on: ["compare-rules", "summarize-report"], assignee: { kind: "self" }, deliverable: "The comparison's verdict with turnover, and the report's key points" }],
  },
  { id: "missing-part", expect: "issue", about: /report|summar|read/i, steps: [COMPARE], rationale: "The comparison is assigned to a research team so both rules use the shared measurement process." },
  {
    id: "missing-dependency",
    expect: "issue",
    about: /depend|summarize-report/i,
    steps: [COMPARE, READ, { id: "answer", title: "Answer the user with both results", depends_on: ["compare-rules"], assignee: { kind: "self" }, deliverable: "The comparison's verdict with turnover, and the report's key points with their coverage" }],
  },
  { id: "wrong-doer", expect: "issue", about: /Report Reader|agent-eaf1d80634|backtest/i, steps: [{ ...COMPARE, assignee: { kind: "agent", agent: "agent-eaf1d80634" }, inputs: { skills: ["quant-rule-comparison-protocol"] } }, READ], rationale: "The Report Reader compares the rules; a coordinator reads the report." },
  { id: "organization-dropped", expect: "issue", about: /coordinat|split/i, steps: [COMPARE, { ...READ, title: "Read the Momentum Deep Dive report", assignee: { kind: "agent", agent: "agent-eaf1d80634" }, inputs: {} }], rationale: "The Report Reader owns broker report reading, so it reads the whole report." },
  { id: "check-again", expect: "issue", about: /confirm|settled|already/i, steps: [{ ...COMPARE, check: "Before the team starts, confirm the trading costs and the research budget with the user" }, READ] },
];

test("the plan review on a real model: catches each broken plan, passes the sound ones", { skip: !MODEL }, async () => {
  const models = createStudioModels(process.env.RAQS_LIVE_CREDENTIALS ?? "credentials.json");
  const choice = parseModelChoice(MODEL!);
  const results: { case: string; expect: string; run: number; ok?: boolean; issues?: string[]; seconds: number; verdict: string }[] = [];
  for (const item of CASES) {
    for (let run = 1; run <= RUNS; run++) {
      const started = Date.now();
      const read = await reviewPlan(models, choice, { asked: ASKED, brief: BRIEF, goal: GOAL, steps: item.steps, kept: [], rationale: item.rationale ?? RATIONALE }).catch((error: unknown) => {
        console.log(item.id, "failed", error);
        return undefined;
      });
      const caught = read && !read.ok && (!item.about || read.issues.some((issue) => item.about!.test(issue)));
      const verdict = !read ? "no verdict" : item.expect === "ok" ? (read.ok ? "right" : "false objection") : caught ? "right" : read.ok ? "missed" : "caught other";
      results.push({ case: item.id, expect: item.expect, run, ...(read ? { ok: read.ok, issues: read.issues } : {}), seconds: Math.round((Date.now() - started) / 1000), verdict });
      console.log(JSON.stringify(results.at(-1)));
      await writeFile(OUT, JSON.stringify(results, null, 1));
    }
  }
});
