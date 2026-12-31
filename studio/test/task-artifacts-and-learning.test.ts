import assert from "node:assert/strict";
import { test } from "node:test";
import { ranMs } from "../src/agent/work.ts";
import { firstSentenceExcerpt } from "../src/http/server.ts";
import { items as timelineItems, emptyTimeline } from "../web/src/chat/model.ts";
import {
  artifactPresentation,
  singleStudyAttachment,
  taskArtifacts,
  type TaskOutputLike,
  type TaskRecord,
} from "../web/src/chat/taskModel.ts";

function sampleOutput(overrides: Partial<TaskOutputLike> = {}): TaskOutputLike {
  return {
    id: "output-1",
    title: "Does combining momentum and low volatility beat either one alone?",
    text: "The historical comparison does not establish that combining momentum and low volatility beats either alone.",
    labels: [],
    source: { plan: "p1", step: "s1", unit: "u1" },
    attachments: [
      {
        kind: "study",
        id: "study-1",
        ref: "study:study-1",
        title: "Does combining momentum and low volatility beat either one alone?",
        line: "Combining momentum and low volatility is not established as better than either alone.",
      },
    ],
    ...overrides,
  };
}

function sampleTask(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: "p1",
    state: "active",
    goal: "Does combining momentum and low volatility beat either one alone?",
    revision: 1,
    steps: [
      {
        id: "s1",
        title: "Does combining momentum and low volatility beat either one alone?",
        status: "delivered",
        revision: 1,
        dependsOn: [],
        delivery: { revision: 1, summary: "Done", evidence: [], items: [] },
      },
    ],
    acceptance: {
      revision: 1,
      conclusion: "The historical comparison does not establish that combining momentum and low volatility beats either alone.",
      delivery: { kind: "output", output: "output-1", publication: "pub-1", sha256: "abc123" },
    },
    ...overrides,
  };
}

test("taskArtifacts collapses an accepted single-study output into ONE Research report deliverable", () => {
  const output = sampleOutput();
  const task = sampleTask();
  assert.equal(singleStudyAttachment(output)?.id, "study-1");

  const items = taskArtifacts(task, [], [output], "4466");
  const deliverables = items.filter((item) => item.role === "deliverable");
  assert.equal(deliverables.length, 1, "accepted single-study output must not duplicate OUT + REPORT cards");
  assert.equal(deliverables[0]!.kind, "study");
  assert.equal(deliverables[0]!.href, "/studies/study-1");
  assert.equal(deliverables[0]!.stepId, "s1");
  assert.equal(deliverables[0]!.stepNumber, 1);
});

test("taskArtifacts keeps non-study attachments alongside a collapsed single-study deliverable", () => {
  const output = sampleOutput({
    attachments: [
      ...sampleOutput().attachments,
      { kind: "file", id: "notes/blend-summary.md", ref: "file:notes/blend-summary.md", title: "blend-summary.md" },
    ],
  });
  const items = taskArtifacts(sampleTask(), [], [output], "4466");
  assert.equal(items.filter((item) => item.role === "deliverable").length, 1);
  assert.equal(items.filter((item) => item.role === "process").length, 1);
  assert.equal(items.find((item) => item.role === "process")?.filePath, "notes/blend-summary.md");
});

test("taskArtifacts keeps accepted team synthesis output as the single final Deliverable and folds member studies into Intermediate files", () => {
  const output = sampleOutput({
    id: "output-team",
    title: "Volume breakout rule comparison",
    attachments: [
      { kind: "study", id: "study-a", ref: "study:study-a", title: "Rule A" },
      { kind: "study", id: "study-b", ref: "study:study-b", title: "Rule B" },
    ],
  });
  const task = sampleTask({
    acceptance: {
      revision: 1,
      conclusion: "Rule B won after costs.",
      delivery: { kind: "output", output: "output-team", publication: "pub-1", sha256: "def456" },
    },
  });
  assert.equal(singleStudyAttachment(output), undefined);
  const all = taskArtifacts(task, [], [output], "2");
  const deliverables = all.filter((item) => item.role === "deliverable");
  const intermediate = all.filter((item) => item.role === "process");
  assert.deepEqual(deliverables.map((d) => ({ kind: d.kind, title: d.title })), [
    { kind: "output", title: "Volume breakout rule comparison" },
  ]);
  assert.deepEqual(intermediate.map((p) => ({ kind: p.kind, title: p.title, href: p.href })), [
    { kind: "study", title: "Rule A", href: "/studies/study-a" },
    { kind: "study", title: "Rule B", href: "/studies/study-b" },
  ]);
});

test("firstSentenceExcerpt splits English & CJK sentences and trims long rationales on word boundaries", () => {
  assert.equal(
    firstSentenceExcerpt("First sentence ends here. Second sentence stays hidden.", 240),
    "First sentence ends here.",
  );
  assert.equal(
    firstSentenceExcerpt("第一句完整总结问题。第二句展开细节。", 240),
    "第一句完整总结问题。",
  );
  const longEnglish = "When a study mentions a baseline strategy without referencing its exact version id in the acceptance ledger it confuses reviewers comparing repeated runs across market refreshes and causes avoidable rework";
  const excerpt = firstSentenceExcerpt(longEnglish, 80);
  assert.ok(excerpt.endsWith("…"), "truncated excerpt ends with ellipsis");
  assert.ok(excerpt.length <= 80, "respects max length");
  assert.ok(!excerpt.endsWith("refere…"), "must not chop mid-word");
  assert.equal(excerpt, "When a study mentions a baseline strategy without referencing its exact…");
});

test("taskArtifacts converges Deliverables to the accepted synthesis Output and moves absorbed step Study into Intermediate files with step provenance", () => {
  const stepStudyOutput = sampleOutput({
    id: "output-study",
    title: "Run the approved fixed-rule backtest",
    source: { mode: "research", plan: "p1", step: "execute_fixed_study", unit: "u2" },
    attachments: [{ kind: "study", id: "study-1", ref: "study:study-1", title: "Run the approved fixed-rule backtest", line: "Returned 50.93% net." }],
  });
  const synthesisOutput = sampleOutput({
    id: "output-synth",
    title: "SSE 50 low-volatility backtest: verified results and reporting gaps",
    text: "Verified performance, turnover, costs and caveats.",
    source: { call: "call_1", file: "conversations/3/reports/synth.md", submitted: 852 },
    attachments: [{ kind: "study", id: "study-1", ref: "study:study-1", title: "Run the approved fixed-rule backtest", line: "Returned 50.93% net." }],
  });
  assert.equal(singleStudyAttachment(stepStudyOutput)?.id, "study-1");
  assert.equal(singleStudyAttachment(synthesisOutput), undefined, "separately authored synthesis file must not collapse into the cited study");

  const task = sampleTask({
    steps: [
      { id: "execute_fixed_study", title: "Run the approved fixed-rule backtest", status: "partial", revision: 5, dependsOn: [] },
      { id: "synthesize_results", title: "Report verified results", status: "delivered", revision: 7, dependsOn: ["execute_fixed_study"] },
    ],
    acceptance: {
      revision: 7,
      conclusion: "Verified 50.93% net return with disclosed reporting gaps.",
      delivery: { kind: "output", output: "output-synth", publication: "pub-7", sha256: "abc" },
    },
  });

  const all = taskArtifacts(task, [], [synthesisOutput, stepStudyOutput], "3");
  const keys = all.map((d) => d.key);
  assert.equal(new Set(keys).size, keys.length, "artifact keys must be unique");
  const deliverables = all.filter((d) => d.role === "deliverable");
  const intermediate = all.filter((d) => d.role === "process");
  assert.deepEqual(deliverables.map((d) => ({ kind: d.kind, title: d.title })), [
    { kind: "output", title: "SSE 50 low-volatility backtest: verified results and reporting gaps" },
  ]);
  assert.deepEqual(intermediate.map((p) => ({ kind: p.kind, title: p.title, stepId: p.stepId, stepNumber: p.stepNumber, href: p.href })), [
    { kind: "study", title: "Run the approved fixed-rule backtest", stepId: "execute_fixed_study", stepNumber: 1, href: "/studies/study-1" },
  ]);

  // Before final acceptance exists (while Task is still running), the finished step Study surfaces as a Deliverable.
  const runningDeliverables = taskArtifacts({ ...task, acceptance: undefined }, [], [stepStudyOutput], "3").filter((d) => d.role === "deliverable");
  assert.deepEqual(runningDeliverables.map((d) => ({ kind: d.kind, title: d.title })), [
    { kind: "study", title: "Run the approved fixed-rule backtest" },
  ]);
});

test("taskArtifacts keeps multiple explicitly output_submitted formal Outputs in Deliverables with root acceptance first", () => {
  const rootOutput = sampleOutput({
    id: "output-main",
    title: "Main strategy report",
    source: { plan: "p1", step: "s2", submitted: 900, file: "reports/main.md" },
    attachments: [],
  });
  const companionOutput = sampleOutput({
    id: "output-companion",
    title: "Data quality addendum",
    source: { plan: "p1", step: "s1", submitted: 850, file: ".raqs-work/241/audit.md" },
    attachments: [],
  });
  const task = sampleTask({
    steps: [
      {
        id: "s1",
        title: "Audit data",
        status: "delivered",
        revision: 1,
        dependsOn: [],
        delivery: {
          revision: 1,
          summary: "Audited",
          evidence: [],
          items: [{ id: "audit", ref: "work:3/u1@10#file=0", filePath: ".raqs-work/241/audit.md", summary: "Audit", stepRevision: 1 }],
        },
      },
      { id: "s2", title: "Synthesize", status: "delivered", revision: 1, dependsOn: ["s1"] },
    ],
    acceptance: {
      revision: 1,
      conclusion: "Delivered both reports.",
      delivery: { kind: "output", output: "output-main", publication: "pub-1", sha256: "xyz" },
    },
  });
  const all = taskArtifacts(task, [], [companionOutput, rootOutput], "3");
  assert.deepEqual(all.filter((d) => d.role === "deliverable").map((d) => d.title), [
    "Main strategy report",
    "Data quality addendum",
  ]);
  assert.equal(all.filter((d) => d.role === "process").length, 0, "explicitly submitted file must not duplicate in Intermediate files");
});

test("timeline items render raqs.plan-issue and legacy platform-sourced messages as notices rather than user chat bubbles", () => {
  const tl = {
    ...emptyTimeline,
    entries: [
      {
        id: 10,
        kind: "raqs.plan-issue",
        data: { plan: "p1", step: "execute_fixed_study", summary: "- issue-1: missing annual breakdown" },
        model: [{ role: "user" as const, content: "Plan p1/execute_fixed_study needs your decision.", timestamp: 1000 }],
      },
      {
        id: 11,
        kind: "pi.user",
        model: [{ role: "user" as const, content: "Plan p1/s2 needs your decision.\n- issue-2\n[Source: the platform, about the work this unit serves; not the user or the coordinating agent.]", timestamp: 2000 }],
      },
      {
        id: 12,
        kind: "raqs.user",
        data: { text: "Please run the backtest." },
        model: [{ role: "user" as const, content: "Please run the backtest.", timestamp: 3000 }],
      },
    ],
  };
  const { items } = timelineItems(tl);
  assert.equal(items.length, 3);
  assert.equal(items[0]!.kind, "notice");
  assert.equal(items[1]!.kind, "notice");
  assert.equal(items[2]!.kind, "user");
});

test("ranMs stays monotonic when evaluated on the same RunningClock epoch with offline downtime", () => {
  const offline = 3_600_000; // 1 hour offline
  const wallStart = 1_795_400_000_000;
  const clockStart = wallStart - offline;
  const runningUnit = { ran: { ms: 0, since: clockStart } };
  const clockAfter30s = clockStart + 30_000;
  const settledUnit = { ran: { ms: ranMs(runningUnit, clockAfter30s) } };
  assert.equal(ranMs(runningUnit, clockAfter30s), 30_000, "running clock excludes offline downtime");
  assert.equal(ranMs(settledUnit, clockAfter30s + 10_000), 30_000, "settled time matches running time without jumping backwards");
});

test("taskArtifacts keeps pure step.delivery.items (work_return files, study drafts, work receipts) in Intermediate files with direct links and accurate labels", () => {
  const task = sampleTask({
    steps: [
      {
        id: "audit",
        title: "Document audited data",
        status: "delivered",
        revision: 2,
        dependsOn: [],
        delivery: {
          revision: 1,
          summary: "Audited",
          evidence: ["work:3/u1@320#file=0"],
          items: [
            { id: "data_execution_audit", ref: "work:3/u1@320#file=0", filePath: ".raqs-work/241/sse50_data_execution_audit.md", summary: "Audit memo", stepRevision: 2 },
          ],
        },
      },
      {
        id: "prepare",
        title: "Prepare and validate the single fixed-rule study",
        status: "delivered",
        revision: 3,
        dependsOn: ["audit"],
        delivery: {
          revision: 1,
          summary: "Prepared frozen study draft",
          evidence: ["art-d6d4f81e5dbf2ddeebd75732"],
          items: [
            { id: "checked_study_draft", ref: "art-d6d4f81e5dbf2ddeebd75732", summary: "Checked study draft", stepRevision: 3 },
          ],
        },
      },
      {
        id: "execute",
        title: "Run the approved fixed-rule backtest",
        status: "partial",
        revision: 5,
        dependsOn: ["prepare"],
        delivery: {
          revision: 2,
          summary: "Measured study results",
          evidence: ["work:3/u2@785"],
          items: [
            { id: "measured_study_results", ref: "work:3/u2@785", summary: "Step 3 work receipt", stepRevision: 5 },
          ],
        },
      },
    ],
    acceptance: undefined,
  });

  const all = taskArtifacts(task, [], [], "3");
  const deliverables = all.filter((i) => i.role === "deliverable");
  const processItems = all.filter((i) => i.role === "process");

  assert.equal(deliverables.length, 0, "unsubmitted step.delivery.items for downstream consumption must not appear as user Deliverables");
  assert.equal(processItems[0]!.filePath, ".raqs-work/241/sse50_data_execution_audit.md");
  assert.equal(processItems[0]!.href, "/notes?path=.raqs-work%2F241%2Fsse50_data_execution_audit.md");
  assert.equal(processItems[1]!.href, "/c/3/tasks/p1?step=prepare", "engine study drafts navigate to their Task step instead of a dead # link");
  assert.equal(processItems[2]!.href, "/c/3/tasks/p1?step=execute", "non-file step receipts navigate to their Task step instead of a dead same-conversation link");
  assert.deepEqual(
    processItems.map((p) => ({ title: p.title, kind: p.kind, pres: artifactPresentation(p) })),
    [
      {
        title: "Data execution audit",
        kind: "file",
        pres: { kindLabel: "Document", badgeCls: "doc", badgeText: "DOC", roleTag: "Document" },
      },
      {
        title: "Checked study draft",
        kind: "record",
        pres: { kindLabel: "Study draft", badgeCls: "rec", badgeText: "DRAFT", roleTag: "Step handoff" },
      },
      {
        title: "Measured study results",
        kind: "record",
        pres: { kindLabel: "Step record", badgeCls: "rec", badgeText: "NOTE", roleTag: "Step handoff" },
      },
    ],
  );
});
