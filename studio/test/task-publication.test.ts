import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { conversationId } from "../src/agent/documents.ts";
import { PlanDoc, resolveSatisfiedIssues, taskStatus, type Plan } from "../src/agent/plan.ts";
import { eligibleTeamEntries, type TeamState } from "../src/team/team.ts";
import { WorkDoc } from "../src/agent/work.ts";
import type { OutputPublication } from "../src/engine/client.ts";
import { selectionAttribution } from "../src/learning/team-attribution.ts";
import { startGateway } from "../src/http/server.ts";
import { call, openStudio, say, scriptedModels, startEngine } from "./support.ts";

test("a self-executed step adopts the exact publication it read and accepts a limited Task on it", async () => {
  const fixture = await startEngine();
  let publication: { output: string; publication: string; reference: string };
  const delivered = (ref: string) => call("plan_deliver", { plan: "p1", step: "note", status: "delivered", summary: "Published the original fee note.", evidence: [ref], items: [{ id: "memo", ref, summary: "Modeled fees and evidence limits.", accepted_for: [] }] });
  const models = scriptedModels(({ last, text }) => {
    if (last.role === "user" && text === "Prepare the fee note") return call("plan_set", { goal: "Publish the fee note", steps: [{ id: "note", title: "Publish the note", assignee: { kind: "self" }, produces: [{ id: "memo", description: "The versioned memo" }] }] });
    if (last.role === "user" && text === "Publish the note") return call("write", { path: "commission.md", content: "Commission is 2.5 bps per side in the frozen model. Broker invoices were unavailable." });
    if (last.role === "user" && text === "Read and adopt the publication") return call("output_read", { id: publication.output, publication: publication.publication, section: "body" });
    if (last.role === "user" && text === "Accept the task with its source limits") return call("plan_deliver", { plan: "p1", revision: 1, accept: { conclusion: "The modeled fee convention is documented.", limitations: ["Actual broker invoices were unavailable."], delivery: { kind: "output", output: publication.output, publication: publication.publication } } });
    if (last.role === "toolResult" && last.toolName === "write") return call("output_submit", { file: "commission.md", title: "Frozen modeled commission" });
    if (last.role === "toolResult" && last.toolName === "output_submit" && !last.isError) {
      publication = JSON.parse(text);
      return delivered(publication.reference);
    }
    if (last.role === "toolResult" && last.toolName === "output_read" && !last.isError) return delivered(JSON.parse(text).evidence_ref);
    return say("Recorded.");
  });
  const studio = await openStudio(fixture, models, "named-output-adoption"), gateway = await startGateway(studio, { port: 0 });
  try {
    const { id } = await studio.conversations.create("Modeled fee note");
    const send = async (message: string) => {
      await studio.conversations.send(id, message);
      await studio.harness.waitForIdle(BG);
    };
    const task = async () => (await (await fetch(`http://127.0.0.1:${gateway.port}/api/conversations/${id}/tasks`)).json()).tasks[0];
    await send("Prepare the fee note");
    await send("Publish the note");
    const refused = await task();
    assert.equal(refused.steps[0].status, "blocked");
    assert.equal(refused.steps[0].delivery.items, undefined);
    await send("Read and adopt the publication");
    assert.equal((await task()).steps[0].delivery.items[0].ref, publication!.reference);
    assert.equal((await task()).task_status, "awaiting_acceptance");
    await send("Accept the task with its source limits");
    const accepted = await task();
    assert.equal(accepted.task_status, "completed_with_limits");
    assert.equal(accepted.acceptance.delivery.publication, publication!.publication);
  } finally {
    await gateway.close();
    await studio.close();
    await fixture.close();
  }
});

test("one Task binds the accepted publication, keeps same-body versions readable, and refuses late acceptance", { timeout: 60_000 }, async () => {
  const fixture = await startEngine();
  let original = "", path = "", submitError = "", late = "";
  const publications: { output: string; publication: string }[] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    const initial = messages.find(message => message.role === "user")?.content;
    if (typeof initial === "string" && initial.startsWith("Work: Verify the auction memo")) return say("The exact desk memo excludes opening auctions and specifies 12 bps per side.");
    const name = last.role === "toolResult" ? last.toolName : "";
    if (last.role === "user") {
      if (text.includes("Start the check")) return call("work_start", { title: "Verify the auction memo", objective: "Give the agreed cost and session convention in plain words." });
      if (text.includes("[Work unit u1")) {
        original = /work:\d+\/u1@\d+/.exec(text)?.[0] ?? original;
        return say("The original Work is available for review.");
      }
      if (text.includes("Adopt the exact handback")) return call("plan_deliver", { plan: "p1", step: "delegate", status: "delivered", summary: "Verified the source convention.", evidence: [original] });
      if (text.includes("Accept unpublished output")) return call("plan_deliver", { plan: "p1", revision: 1, accept: {
        conclusion: "A missing publication is not a delivery.", limitations: [],
        delivery: { kind: "output", output: "output-0123456789abcdef", publication: "pub-0123456789abcdef01234567" },
      } });
      if (text.includes("Publish appendix A")) return call("write", { path: "conditions.md", content: "A: prepared on the original assumptions." });
      if (text.includes("Publish appendix B")) return call("write", { path: "conditions.md", content: "B: includes the revised appendix." });
      if (text.includes("Accept publication A")) return call("plan_deliver", { plan: "p1", revision: 1, accept: { conclusion: "The documented convention is verified.", limitations: [], delivery: { kind: "output", ...publications[0]! } } });
      if (text.includes("Revise the task title")) return call("plan_set", { plan: "p1", why: "Clarify that the accepted memo covers the auction convention.", goal: "Verify the revised auction memo scope", steps: [{ id: "delegate", title: "Verify the fee and auction convention" }] });
      if (text.includes("Reopen scope before cancel")) return call("plan_set", { plan: "p1", why: "Expand scope before cancelling the unaccepted revision.", goal: "Verify the expanded auction memo scope", steps: [{ id: "delegate", title: "Verify the fee and auction convention" }] });
      if (text.includes("Replay old acceptance")) return call("plan_deliver", { plan: "p1", revision: 1, accept: { conclusion: "A late old conclusion.", limitations: [], delivery: { kind: "output", ...publications[0]! } } });
      if (text.includes("Cancel this task")) return call("plan_control", { plan: "p1", action: "cancel" });
      if (text.includes("Replay after cancellation")) return call("plan_deliver", { plan: "p1", revision: 3, accept: { conclusion: "A late current-revision conclusion.", limitations: [], delivery: { kind: "output", ...publications[1]! } } });
      if (text.includes("Accept a limited answer")) return fauxAssistantMessage([
        fauxText("The memo supports 12 basis points per side and excludes opening call auctions. Actual fills remain unverified."),
        fauxToolCall("plan_deliver", { plan: "p1", revision: 2, accept: { conclusion: "Verified the policy.", limitations: ["Actual fills remain unverified."], delivery: { kind: "answer" } } }),
      ], { stopReason: "toolUse" });
    }
    if (name === "write") {
      path = /"workspace_path":"([^"]+)"/.exec(text)?.[1] ?? "";
      return call("output_submit", { unit: "u1", title: "Auction memo verification", attach: [path] });
    }
    if (name === "output_submit" && last.role === "toolResult") {
      if (last.isError) submitError = text;
      else {
        const value = JSON.parse(text);
        publications.push({ output: value.output, publication: value.publication });
      }
    }
    if (name === "plan_deliver" && last.role === "toolResult" && last.isError) late = text;
    if (name === "plan_control" && last.role === "toolResult" && last.isError) late = text;
    return say("Recorded the requested action.");
  });
  const studio = await openStudio(fixture, models, "task-publication");
  const gateway = await startGateway(studio, { port: 0 });
  const base = `http://127.0.0.1:${gateway.port}`;
  try {
    const { id } = await studio.conversations.create("Auction memo verification");
    const owner = conversationId(id)!;
    const task = async () => {
      const result = await fetch(base + `/api/conversations/${id}/tasks`);
      assert.equal(result.status, 200);
      return (await result.json() as { tasks: any[] }).tasks[0]!;
    };
    const send = async (text: string) => {
      await studio.conversations.send(id, text);
      await studio.harness.waitForIdle(BG);
    };
    await send("Start the check");
    const deadline = Date.now() + 15_000;
    while (!original) {
      if (Date.now() > deadline) assert.fail(JSON.stringify(await studio.harness.snapshot(WorkDoc, owner, BG)));
      await delay(20);
    }
    const created = await task();
    assert.equal(created.made.by, "delegation");
    assert.equal(created.made.unit, "u1");
    assert.equal(created.id, (await studio.harness.snapshot(WorkDoc, owner, BG))!.units.u1!.plan);
    assert.equal(created.acceptance, null);
    await send("Adopt the exact handback");
    assert.equal((await task()).task_status, "awaiting_acceptance");
    await send("Accept unpublished output");
    assert.match(late, /No publication/);
    assert.equal((await task()).task_status, "awaiting_acceptance");
    await send("Publish appendix A");
    assert.equal(publications.length, 1, submitError);
    assert.equal((await task()).task_status, "awaiting_acceptance");
    await send("Accept publication A");
    assert.equal((await task()).task_status, "completed", late);
    await send("Publish appendix B");
    assert.equal(publications.length, 2, submitError);
    const [first, second] = publications;
    assert.equal(first!.output, second!.output);
    assert.notEqual(first!.publication, second!.publication);
    const priorPath = `/api/outputs/${first!.output}/publications/${first!.publication}`;
    const nextPath = `/api/outputs/${second!.output}/publications/${second!.publication}`;
    const earlier = await fetch(base + priorPath).then(r => r.json()) as OutputPublication;
    const newer = await fetch(base + nextPath).then(r => r.json()) as OutputPublication;
    assert.equal(earlier.body.sha256, newer.body.sha256);
    assert.equal(earlier.current, false);
    assert.equal(newer.current, true);
    const history = await fetch(base + "/api/outputs/" + second!.output + "/publications").then(r => r.json()) as { items: { publication: string }[] };
    assert.deepEqual(history.items.map(item => item.publication), [second!.publication, first!.publication]);
    assert.match(await fetch(base + priorPath + "/attachments/0").then(r => r.text()), /A: prepared/);
    assert.match(await fetch(base + nextPath + "/attachments/0").then(r => r.text()), /B: includes/);
    assert.equal((await task()).acceptance.delivery.publication, first!.publication);
    const unauthorized = await fetch(base + priorPath + "/evidence?reference=" + encodeURIComponent("work:2/u1@999"));
    assert.equal(unauthorized.ok, false);
    // Unified Artifact API (/api/outputs/:id?publication=...) returns full provenance, semantic evidence, and snapshot flags.
    const unifiedEarlier = await fetch(base + `/api/outputs/${first!.output}?publication=${first!.publication}`).then(r => r.json()) as any;
    const unifiedNewer = await fetch(base + `/api/outputs/${second!.output}?publication=${second!.publication}`).then(r => r.json()) as any;
    assert.equal(unifiedEarlier.snapshot.current, false);
    assert.equal(unifiedEarlier.snapshot.matches_current_body, false);
    assert.equal(unifiedEarlier.attachments[0].published_index, 0);
    assert.equal(unifiedEarlier.attachments[0].matches_current, false, "earlier attachment sha differs from current workspace");
    assert.equal(unifiedNewer.snapshot.current, true);
    assert.equal(unifiedNewer.snapshot.matches_current_body, true);
    assert.equal(unifiedNewer.attachments[0].matches_current, true);
    assert.ok(unifiedEarlier.publications.length === 2, "unified page keeps formal publication history");
    assert.ok(unifiedEarlier.locate !== undefined, "unified page keeps conversation location");
    assert.ok(unifiedEarlier.evidence_items.some((item: any) => item.handle === original && item.label.includes("Verify the auction memo")));
    // Enriched Work evidence parity between strict /api/outputs/:id/evidence and human-UI /api/work-results.
    const fromWorkReader = await fetch(base + `/api/work-results?reference=${encodeURIComponent(original)}`).then(r => r.json()) as any;
    assert.equal(fromWorkReader.evidence_ref, original);
    assert.equal(fromWorkReader.unit_title, "Verify the auction memo");
    assert.match(fromWorkReader.text, /excludes opening auctions/);
    const fromOutputEvidence = await fetch(base + `/api/outputs/${first!.output}/evidence?reference=${encodeURIComponent(original)}&publication=${first!.publication}`).then(r => r.json()) as any;
    const publishedEvidence = await fetch(base + priorPath + `/evidence?reference=${encodeURIComponent(original)}`);
    assert.equal(publishedEvidence.status, 200);
    assert.deepEqual(await publishedEvidence.json(), fromOutputEvidence);
    assert.equal(fromOutputEvidence.evidence_ref, original);
    assert.equal(fromOutputEvidence.unit_title, "Verify the auction memo");
    assert.match(fromOutputEvidence.text, /excludes opening auctions/);
    // Unknown/invalid handle to /api/evidence/origin cleanly reports has_artifact=false.
    const badOrigin = await fetch(base + `/api/evidence/origin?reference=${encodeURIComponent("study-schema")}`).then(r => r.json()) as any;
    assert.equal(badOrigin.has_artifact, false);
    assert.equal(badOrigin.study, null);
    // Frozen .raqs-versions snapshot paths cannot be overwritten through /api/files/save.
    const frozenSave = await fetch(base + "/api/files/save", {
      method: "POST",
      headers: { "content-type": "application/json", "x-raqs-token": gateway.token },
      body: JSON.stringify({ path: `.raqs-versions/${"a".repeat(64)}/${"b".repeat(64)}/contract.md`, text: "tampered" }),
    });
    assert.equal(frozenSave.status, 409);
    await unlink(join(fixture.root, "task-publication", "workspace-history", "objects", earlier.attachments[0]!.sha256!));
    const missing = await fetch(base + priorPath).then(r => r.json()) as OutputPublication;
    assert.equal(missing.attachments[0]!.missing, true);
    assert.equal((await fetch(base + priorPath + "/attachments/0")).status, 404);
    assert.match(await fetch(base + nextPath + "/attachments/0").then(r => r.text()), /B: includes/);
    assert.equal((await task()).task_status, "awaiting_acceptance");
    await send("Revise the task title");
    assert.equal((await task()).task_status, "awaiting_acceptance");
    assert.equal((await task()).revisions[0].why, "Clarify that the accepted memo covers the auction convention.");
    await send("Replay old acceptance");
    assert.match(late, /active Plan revision changed/);
    assert.equal((await task()).acceptance, null);
    await send("Accept a limited answer");
    const accepted = await task();
    assert.equal(accepted.task_status, "completed_with_limits", late);
    assert.equal(accepted.acceptance.delivery.kind, "answer");
    const reply = await fetch(base + `/api/conversations/${id}/tasks/p1/answers/${accepted.acceptance.delivery.entry}`).then(r => r.json()) as { text: string };
    assert.match(reply.text, /Actual fills remain unverified/);
    assert.equal((await studio.harness.snapshot(PlanDoc, owner, BG))!.plans.p1!.acceptances?.length, 2);
    // C5 first-committer-wins: an already accepted and completed Plan refuses late cancellation.
    await send("Cancel this task");
    assert.match(late, /already accepted and completed/);
    assert.equal((await task()).task_status, "completed_with_limits");
    // Once revised (unaccepted revision 3), cancellation succeeds and refuses subsequent late acceptance.
    await send("Reopen scope before cancel");
    assert.equal((await task()).task_status, "awaiting_acceptance");
    await send("Cancel this task");
    assert.equal((await task()).task_status, "cancelled");
    await send("Replay after cancellation");
    assert.match(late, /active Plan revision changed/);
    assert.equal((await task()).acceptance, null);
  } finally {
    await gateway.close();
    await studio.close();
    await fixture.close();
  }
});


test("selection loss requires a separately graded exact candidate set", () => {
  const candidates = [{ id: "e1", text: "Complete original answer" }, { id: "e2", text: "Limited answer" }];
  const grades = { evidence: "independent-rubric-receipt", scores: candidates.map((candidate, index) => ({
    entry: candidate.id, sha256: createHash("sha256").update(candidate.text).digest("hex"), score: index === 0 ? 1 : 0.25,
  })) };
  assert.equal(selectionAttribution(candidates, "e2").status, "unknown");
  assert.equal(selectionAttribution(candidates, "e3", grades).status, "unknown");
  assert.equal(selectionAttribution([{ ...candidates[0]!, text: "Revised original" }, candidates[1]!], "e2", grades).status, "unknown");
  assert.deepEqual(selectionAttribution(candidates, "e2", grades), {
    status: "measured", evidence: grades.evidence, selected: "e2", oracle: 1, loss: 0.75, selected_score: 0.25,
  });
});

test("taskStatus reflects Plan and Ask-first approval holds, resolveSatisfiedIssues clears repaired step issues, and eligibleTeamEntries drops superseded v1s", () => {
  const basePlan: Plan = {
    id: "p1",
    goal: "Check mode-aware status",
    revision: 1,
    state: "active",
    steps: [
      { id: "study", title: "Run study", assignee: { kind: "study" }, dependsOn: [], revision: 1, status: "pending" },
    ],
    issues: {
      "issue-0123456789abcdef01234567": { id: "issue-0123456789abcdef01234567", step: "study", reason: "method_blocked", summary: "Draft missing", decisions: [] },
      "issue-fedcba9876543210fedcba98": { id: "issue-fedcba9876543210fedcba98", step: "study", item: "table", reason: "scope_conflict", summary: "Wrong universe", original: { ref: "work:1/u1@2", stepRevision: 1 }, decisions: [] },
    },
  };
  assert.equal(taskStatus(basePlan, false, false, false, "auto"), "working");
  assert.equal(taskStatus(basePlan, false, false, false, "plan"), "needs_you");
  assert.equal(taskStatus(basePlan, false, false, false, "approve"), "needs_you");
  assert.equal(taskStatus({ ...basePlan, stepApprovals: { study: 1 } }, false, false, false, "approve"), "working");

  resolveSatisfiedIssues(basePlan, "study", "delivered", [{ id: "table", ref: "work:1/u2@5" }]);
  assert.equal(basePlan.issues!["issue-0123456789abcdef01234567"]!.resolution?.state, "resolved");
  assert.equal(basePlan.issues!["issue-fedcba9876543210fedcba98"]!.resolution?.state, "resolved");

  const state: TeamState = {
    origin: "req-1",
    question: "Compare candidates",
    topology: "diverge",
    kind: "work",
    next: 3,
    round: 1,
    roundStart: 0,
    rounds: [],
    pool: { toolCalls: 200, deadline: 1000 },
    stages: [],
    board: [
      { id: "e1", stage: 0, by: "m1", kind: "result", status: "done", text: "v1 text", refs: [], informed_by: [] },
      { id: "e2", stage: 0, by: "m2", kind: "result", status: "done", text: "m2 text", refs: [], informed_by: [] },
      { id: "e3", stage: 2, by: "m1", kind: "revision", revises: "e1", status: "done", text: "v2 text", refs: [], informed_by: [] },
    ],
    selection: { method: "judge", outcome: "selected", winner: "m1", entry: "e3", reasons: "Verified v2", excluded: [{ entry: "e2", reason: "Unverified" }] },
  };
  assert.deepEqual(eligibleTeamEntries(state).map(entry => entry.id), ["e3"]);
});

test("mandatory review blocks acceptance before sign-off, refuses post-acceptance plan/step gates and late decisions, and re-enables cleanly after explicit revision (CX-RA-13)", async () => {
  const fixture = await startEngine();
  let publication: { output: string; publication: string; reference: string };
  const delivered = (ref: string) => call("plan_deliver", { plan: "p1", step: "note", status: "delivered", summary: "Published the original fee note.", evidence: [ref], items: [{ id: "memo", ref, summary: "Modeled fees and evidence limits.", accepted_for: [] }] });
  let acceptError = "";
  const models = scriptedModels(({ last, text }) => {
    if (last.role === "user" && text === "Prepare the fee note") return call("plan_set", { goal: "Publish the fee note", steps: [{ id: "note", title: "Publish the note", assignee: { kind: "self" }, produces: [{ id: "memo", description: "The versioned memo" }] }] });
    if (last.role === "user" && text === "Publish and adopt") return call("write", { path: "commission.md", content: "Commission is 2.5 bps per side." });
    if (last.role === "user" && text === "Read and adopt") return call("output_read", { id: publication.output, publication: publication.publication, section: "body" });
    if (last.role === "user" && text === "Accept rev 1") return call("plan_deliver", { plan: "p1", revision: 1, accept: { conclusion: "Fee convention documented.", limitations: ["No broker invoices."], delivery: { kind: "output", output: publication.output, publication: publication.publication } } });
    if (last.role === "user" && text === "Revise plan to rev 2") return call("plan_set", { plan: "p1", why: "Reopen scope for v2 broker check", goal: "Publish the fee note v2", steps: [{ id: "note", title: "Publish the note", assignee: { kind: "self" }, produces: [{ id: "memo", description: "The versioned memo" }] }] });
    if (last.role === "user" && text === "Accept rev 2") return call("plan_deliver", { plan: "p1", revision: 2, accept: { conclusion: "Fee convention v2 documented.", limitations: ["Still modeled."], delivery: { kind: "output", output: publication.output, publication: publication.publication } } });
    if (last.role === "toolResult" && last.toolName === "write") return call("output_submit", { file: "commission.md", title: "Frozen modeled commission" });
    if (last.role === "toolResult" && last.toolName === "output_submit" && !last.isError) {
      publication = JSON.parse(text);
      return say("Published.");
    }
    if (last.role === "toolResult" && last.toolName === "output_read" && !last.isError) return delivered(JSON.parse(text).evidence_ref);
    if (last.role === "toolResult" && last.toolName === "plan_deliver" && last.isError) acceptError = text;
    return say("Recorded.");
  });
  const studio = await openStudio(fixture, models, "cx-ra-13-ordering");
  const gateway = await startGateway(studio, { port: 0 });
  try {
    const { id } = await studio.conversations.create("CX-RA-13 ordering");
    const send = async (message: string) => {
      await studio.conversations.send(id, message);
      await studio.harness.waitForIdle(BG);
    };
    const task = async () => (await (await fetch(`http://127.0.0.1:${gateway.port}/api/conversations/${id}/tasks`)).json()).tasks[0];
    const postReview = async (payload: Record<string, unknown>) => {
      const r = await fetch(`http://127.0.0.1:${gateway.port}/api/conversations/${id}/plans/p1/mandatory-review`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-raqs-token": gateway.token },
        body: JSON.stringify({ reviewer: "independent-reviewer", ...payload }),
      });
      return { status: r.status, body: (await r.json()) as Record<string, any> };
    };
    await send("Prepare the fee note");
    await send("Publish and adopt");
    await send("Read and adopt");

    // 1. Pre-acceptance step-level gate on an ALREADY-DELIVERED step MUST report task_status="blocked" (NOT awaiting_acceptance)
    //    matching review_blocker, and block acceptance until approved (MCA-RA-P1-2).
    const stepGate = await postReview({ action: "require", step: "note", reason: "Verify delivered fee note before acceptance" });
    assert.equal(stepGate.status, 200);
    const stepReqId = (stepGate.body.steps.find((s: { id: string }) => s.id === "note") as { mandatoryReview: { requestId: string } }).mandatoryReview.requestId;
    const stepBlockedTask = await task();
    assert.equal(stepBlockedTask.task_status, "blocked", "delivered step with pending mandatoryReview must be blocked, not awaiting_acceptance");
    assert.equal(stepBlockedTask.review_blocker?.scope, "step");
    assert.equal(stepBlockedTask.review_blocker?.step, "note");
    assert.equal(stepBlockedTask.review_blocker?.state, "pending");
    await send("Accept rev 1");
    assert.match(acceptError, /blocked by mandatory review gate/);
    assert.equal((await task()).acceptance, null);
    const approveStep = await postReview({ action: "decide", step: "note", decision: "approved", revision: 1, request_id: stepReqId, reason: "Delivered step verified" });
    assert.equal(approveStep.status, 200);
    const unblockedStepTask = await task();
    assert.equal(unblockedStepTask.task_status, "awaiting_acceptance");
    assert.equal(unblockedStepTask.review_blocker, undefined);

    // 2. Pre-acceptance plan-level gate also blocks acceptance until approved.
    acceptError = "";
    const gate1 = await postReview({ action: "require", reason: "Check fee basis before acceptance" });
    assert.equal(gate1.status, 200);
    const req1 = gate1.body.mandatoryReview.requestId as string;
    assert.equal((await task()).review_blocker?.state, "pending");
    await send("Accept rev 1");
    assert.match(acceptError, /blocked by mandatory review gate/);
    assert.equal((await task()).acceptance, null);

    // 2. Approve rev 1 gate -> acceptance succeeds.
    const approve1 = await postReview({ action: "decide", decision: "approved", revision: 1, request_id: req1, reason: "Basis checked" });
    assert.equal(approve1.status, 200);
    await send("Accept rev 1");
    const acc1 = await task();
    assert.equal(acc1.task_status, "completed_with_limits");
    assert.equal(acc1.review_blocker, undefined);

    // 3. Post-acceptance plan-level gate, step-level gate, and late decision are all refused 409; publication stays intact.
    const latePlanGate = await postReview({ action: "require", reason: "Late plan gate" });
    assert.equal(latePlanGate.status, 409);
    assert.equal(latePlanGate.body.error?.code ?? latePlanGate.body.code, "mandatory_review_already_accepted");
    const lateStepGate = await postReview({ action: "require", step: "note", reason: "Late step gate" });
    assert.equal(lateStepGate.status, 409);
    assert.equal(lateStepGate.body.error?.code ?? lateStepGate.body.code, "mandatory_review_already_accepted");
    const lateDecide = await postReview({ action: "decide", decision: "rejected", revision: 1, request_id: req1, reason: "Late reject" });
    assert.equal(lateDecide.status, 409);
    assert.equal(lateDecide.body.error?.code ?? lateDecide.body.code, "mandatory_review_already_accepted");
    const afterLate = await task();
    assert.equal(afterLate.task_status, "completed_with_limits");
    assert.equal(afterLate.review_blocker, undefined);
    assert.equal(afterLate.acceptance?.delivery?.publication, publication!.publication);

    // 4. Explicit plan revision (rev 2) re-enables pre-execution mandatory review while keeping rev 1 publication readable.
    await send("Revise plan to rev 2");
    assert.equal((await task()).revision, 2);
    assert.equal((await task()).acceptance, null);
    const gate2 = await postReview({ action: "require", reason: "Review v2 scope before acceptance" });
    assert.equal(gate2.status, 200);
    assert.equal((await task()).review_blocker?.state, "pending");
    acceptError = "";
    await send("Accept rev 2");
    assert.match(acceptError, /blocked by mandatory review gate/);
    const approve2 = await postReview({ action: "decide", decision: "approved", revision: 2, request_id: gate2.body.mandatoryReview.requestId, reason: "v2 approved" });
    assert.equal(approve2.status, 200);
    await send("Accept rev 2");
    assert.equal((await task()).task_status, "completed_with_limits");
    assert.equal((await fetch(`http://127.0.0.1:${gateway.port}/api/outputs/${publication!.output}/publications/${publication!.publication}`)).status, 200);
  } finally {
    await gateway.close();
    await studio.close();
    await fixture.close();
  }
});
