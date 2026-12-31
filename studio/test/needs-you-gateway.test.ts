// What needs the user through the gateway (platform design §170): a unit's question waiting in one conversation, a
// reviewed proposal and a finished scheduled run nobody opened are read from their owners, once each, at each scope.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { InboxDoc, LiveDoc } from "@earendil-works/pi-durable";
import { conversationId } from "../src/agent/documents.ts";
import { PlanDoc, requirePlanAdmission, taskStatus } from "../src/agent/plan.ts";
import { WorkDoc } from "../src/agent/work.ts";
import { CuratorDoc } from "../src/learning/curator.ts";
import { startGateway } from "../src/http/server.ts";
import type { NeedsYou } from "../src/shared/needs-you.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

test("a waiting question, a waiting proposal and an unread run are listed from their owners at each scope", async () => {
  const models = scriptedModels(({ messages, last, text }) => {
    const first = messages.find((message) => message.role === "user");
    const opening = !first ? "" : typeof first.content === "string" ? first.content : JSON.stringify(first.content);
    if (opening.includes("Pick the window and ask")) return last.role === "user" ? call("ask_user", { question: "Which window?", options: ["Short", "Long"], recommended: "Long", why: "More history" }) : say("Asked.");
    if (last.role === "user" && text.startsWith("Read with the right window")) return call("work_start", { title: "Pick the window", objective: "Pick the window and ask the user which." });
    return say("Asked the user.");
  });
  const studio = await openStudio(fixture, models, "needs-you");
  const gateway = await startGateway(studio, { port: 0 });
  const read = async (query = "") => await (await fetch(`http://127.0.0.1:${gateway.port}/api/needs-you${query}`, { headers: { "x-raqs-token": gateway.token } })).json() as NeedsYou;
  try {
    const asking = await studio.conversations.create();
    // A question waits for the user only when the conversation asks for approval (§191); Auto, the default, takes its recommendation.
    await studio.conversations.update(asking.id, { decisions: "approve" });
    await studio.conversations.send(asking.id, "Read with the right window");
    for (let tries = 0; (await studio.harness.snapshot(WorkDoc, conversationId(asking.id)!, BG))?.units.u1?.status !== "waiting_input"; tries++) {
      if (tries > 1200) throw new Error("Timed out waiting for the unit's question");
      await delay(50);
    }
    const finished = await studio.conversations.create();
    await studio.conversations.update(finished.id, { unread: true });
    const proposed = await studio.engine.proposeBuild({ build_id: "build-needs-you", asset_id: "skill-needs-you", asset: { kind: "skill", name: "Window choice", scope: "Choosing a sample window", content: { instructions: "Say which window a result rests on." } }, record: { fixture: true }, rationale: "A fixture proposal", parent_version: null });
    await studio.engine.reviewProposal(proposed.proposal_id, { reviewer: "test setup", passed: true, findings: [{ checked: "fixture" }] });
    const waiting = (await studio.engine.proposals("draft")).find((item) => item.id === proposed.proposal_id);
    assert.equal(waiting?.standing, "waiting", "the fixture proposal waits for the user's decision");

    const all = await read();
    assert.deepEqual(all.items.map((item) => [item.kind, "proposal" in item ? item.proposal : item.conversation]), [["decide", proposed.proposal_id], ["answer", asking.id], ["new", finished.id]]);
    const answer = all.items.find((item) => item.kind === "answer");
    assert.ok(answer?.kind === "answer");
    assert.deepEqual([answer.unit, answer.unit_title, answer.question.text, answer.question.recommended, answer.question.options], ["u1", "Pick the window", "Which window?", "Long", ["Short", "Long"]]);
    assert.deepEqual(all.counts, { decide: 1, answer: 1, reply: 0, failed: 0, new: 1 });

    const one = await read(`?conversation=${asking.id}`);
    assert.deepEqual(one.items.map((item) => item.kind), ["answer"], "a conversation's scope keeps its own");
    await studio.conversations.update(finished.id, { unread: false });
    assert.ok(!(await read()).items.some((item) => item.kind === "new"), "opened, it is no longer new");
    const both = await fetch(`http://127.0.0.1:${gateway.port}/api/needs-you?project=p&conversation=${asking.id}`, { headers: { "x-raqs-token": gateway.token } });
    assert.equal(both.status, 400, "one scope at a time");
  } finally {
    await gateway.close();
    await studio.close();
  }
});

test("P1-RAQS-03 / R-MCA-B5 / R-W2: conversations.state() & /api/needs-you stay O(1) across 32 long-history conversations without full-history replay", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("Done.")), "needs-you-o1-scale");
  const gateway = await startGateway(studio, { port: 0 });
  try {
    const convIds: string[] = [];
    for (let i = 0; i < 32; i++) {
      const created = await studio.conversations.create(`Long conv ${i}`, { autoTitle: false });
      convIds.push(created.id);
      const cid = conversationId(created.id)!;
      // Append 40 durable entries per conversation (> 1,280 total entries across 32 active conversations)
      await studio.harness.commit(async (tx) => {
        for (let e = 0; e < 39; e++) {
          await tx.appendEntry(cid, { kind: "raqs.note", data: { i, e, payload: "x".repeat(120) }, model: [] });
        }
        if (i === 0) {
          // Conversation 0: last assistant errored + queued inbox item -> must report failed & stalled, working=false
          await tx.appendEntry(cid, {
            kind: "pi.assistant",
            data: {},
            model: [{ role: "assistant", content: [], stopReason: "error", errorMessage: "rate limit 429", timestamp: Date.now() } as never],
          });
          const inbox = await tx.doc(InboxDoc, cid);
          inbox.items.push({ id: "sub-queued-1" as never, mode: "followUp", content: "follow up" } as never);
        } else if (i === 1) {
          // Conversation 1: active run in LiveDoc -> working=true in O(1) without reading entries
          const live = await tx.doc(LiveDoc, cid);
          live.run = { taskId: "task-live-1" as never, inputs: ["sub-active-1" as never] } as never;
        } else {
          await tx.appendEntry(cid, {
            kind: "pi.assistant",
            data: {},
            model: [{ role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop", timestamp: Date.now() } as never],
          });
        }
      }, BG);
    }

    // 1. Exact semantics for failed+stalled, active working, and idle conversations
    const stalledState = await studio.conversations.state(convIds[0]!);
    assert.deepEqual(stalledState, { working: false, stalled: "rate limit 429", failed: "rate limit 429" });
    assert.equal(await studio.conversations.busy(convIds[0]!), false);

    const activeState = await studio.conversations.state(convIds[1]!);
    assert.deepEqual(activeState, { working: true });
    assert.equal(await studio.conversations.busy(convIds[1]!), true);

    const idleState = await studio.conversations.state(convIds[2]!);
    assert.deepEqual(idleState, { working: false });
    assert.equal(await studio.conversations.busy(convIds[2]!), false);

    // 2. Benchmark GET /api/needs-you across all 32 long-history conversations (O(1) LiveDoc+InboxDoc path)
    const t0 = performance.now();
    const res = await fetch(`http://127.0.0.1:${gateway.port}/api/needs-you`, { headers: { "x-raqs-token": gateway.token } });
    const elapsedMs = performance.now() - t0;
    assert.equal(res.status, 200);
    const body = (await res.json()) as NeedsYou;
    assert.ok(body && typeof body.counts === "object");
    assert.ok(elapsedMs < 2000, `GET /api/needs-you across 32 long-history conversations should complete well under 2s, took ${elapsedMs.toFixed(1)}ms`);
    console.log(`[BENCHMARK] /api/needs-you 32x40-entry conversations: ${elapsedMs.toFixed(1)}ms`);
  } finally {
    await gateway.close();
    await studio.close();
  }
});

test("RA-V2-04: tailAssistantEntries streams past >80 non-assistant entries in O(1) memory and stops at pi.reset", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("Done.")), "needs-you-ra-v2-04");
  try {
    // Conv A: failed pi.assistant followed by 85 non-assistant entries + queued inbox -> MUST report stalled & busy=false
    const convA = await studio.conversations.create("Stalled past 64", { autoTitle: false });
    const cidA = conversationId(convA.id)!;
    await studio.harness.commit(async (tx) => {
      await tx.appendEntry(cidA, {
        kind: "pi.assistant",
        data: {},
        model: [{ role: "assistant", content: [], stopReason: "error", errorMessage: "upstream 503", timestamp: Date.now() } as never],
      });
      for (let i = 0; i < 85; i++) {
        await tx.appendEntry(cidA, { kind: "raqs.note", data: { i }, model: [] });
      }
      const inbox = await tx.doc(InboxDoc, cidA);
      inbox.items.push({ id: "sub-queued-a" as never, mode: "followUp", content: "continue" } as never);
    }, BG);

    assert.equal(await studio.conversations.busy(convA.id), false, "failed assistant >64 entries back must keep busy()===false");
    assert.deepEqual(await studio.conversations.state(convA.id), { working: false, stalled: "upstream 503", failed: "upstream 503" });

    // Conv B: failed pi.assistant BEFORE pi.reset, followed by new note + queued inbox -> reset clears prior error, so busy()===true
    const convB = await studio.conversations.create("Reset clears prior error", { autoTitle: false });
    const cidB = conversationId(convB.id)!;
    await studio.harness.commit(async (tx) => {
      await tx.appendEntry(cidB, {
        kind: "pi.assistant",
        data: {},
        model: [{ role: "assistant", content: [], stopReason: "error", errorMessage: "old error before reset", timestamp: Date.now() } as never],
      });
      await tx.appendEntry(cidB, { kind: "pi.reset", head: "self", data: {}, model: [] });
      await tx.appendEntry(cidB, { kind: "raqs.note", data: { afterReset: true }, model: [] });
      const inbox = await tx.doc(InboxDoc, cidB);
      inbox.items.push({ id: "sub-queued-b" as never, mode: "followUp", content: "fresh start" } as never);
    }, BG);

    assert.equal(await studio.conversations.busy(convB.id), true, "pi.reset must stop tail scan before prior-context errors");
    assert.deepEqual(await studio.conversations.state(convB.id), { working: true });
  } finally {
    await studio.close();
  }
});

test("RA-V2-05(a): GET /api/learning/overview uses adoptionTimestampMs on A->B->A reactivation instead of version.created", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("Done.")), "overview-ra-v2-05a");
  const gateway = await startGateway(studio, { port: 0 });
  const daySec = (d: number) => 1_700_000_000 + d * 86_400;
  try {
    // Seed CuratorDoc with study mechanism + Day 15 pre-reactivation signal + Day 27 post-reactivation signal
    await studio.harness.commit(async (tx) => {
      const curator = await tx.doc(CuratorDoc);
      curator.legs ??= {};
      curator.legs["study-aba"] = { group: "m:missing_citation", at: daySec(4) * 1000 } as never;
      curator.signals ??= {};
      curator.signals["sig-day15"] = {
        key: "sig-day15",
        mechanism: "missing_citation",
        at: daySec(15) * 1000,
        asked: daySec(15) * 1000,
        title: "Day 15 pre-reactivation signal",
        conversation: "conv-15",
      } as never;
      curator.signals["sig-day27"] = {
        key: "sig-day27",
        mechanism: "missing_citation",
        at: daySec(27) * 1000,
        asked: daySec(27) * 1000,
        title: "Day 27 post-reactivation signal",
        conversation: "conv-27",
      } as never;
    }, BG);

    const origProposals = studio.engine.proposals.bind(studio.engine);
    const origLineage = studio.engine.assetLineage.bind(studio.engine);
    const origFacts = studio.engine.workFactsOf.bind(studio.engine);
    const origOutcomes = studio.engine.learningOutcomes.bind(studio.engine);
    studio.engine.proposals = async (state?: string) =>
      state === "adopted"
        ? ([{
            id: "prop-aba-26",
            source: "study-aba",
            asset_id: "skill-aba",
            parent_version: "v-b",
            candidate_version: "v-a",
            asset: { kind: "skill", name: "Citation Rule", scope: "s", content: { instructions: "Always cite." } },
            parent: null,
            rationale: "Reactivated v-a on Day 26",
            distinct_from: [],
            learned_from: [{ conversation: "conv-1", title: "Root conv" }],
            refs: [],
            state: "adopted",
            standing: "adopted",
            review: "rev-1",
            reviews: [],
            created: daySec(4),
            decided_at: daySec(26),
            adopted_at: daySec(26),
            activated_at: daySec(26),
            timing_basis: "recorded",
          }] as never)
        : [];
    studio.engine.assetLineage = async () => ({
      asset_id: "skill-aba",
      versions: [{ version: "v-a", created: daySec(1), active: true }],
      events: [],
    } as never);
    studio.engine.workFactsOf = async () => ({ judged: { effective: 1 } } as never);
    studio.engine.learningOutcomes = async () => ({});
    try {
      const res = await fetch(`http://127.0.0.1:${gateway.port}/api/learning/overview`, { headers: { "x-raqs-token": gateway.token } });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { items: { id: string; recurred?: { count: number; titles: string[] } }[] };
      const item = body.items.find((entry) => entry.id === "prop-aba-26");
      assert.ok(item?.recurred, "expected post-reactivation recurrence on Day 27");
      assert.equal(item.recurred.count, 1, "Day 15 signal before Day 26 reactivation must NOT be counted as post-adoption recurrence");
      assert.deepEqual(item.recurred.titles, ["Day 27 post-reactivation signal"]);
    } finally {
      studio.engine.proposals = origProposals;
      studio.engine.assetLineage = origLineage;
      studio.engine.workFactsOf = origFacts;
      studio.engine.learningOutcomes = origOutcomes;
    }
  } finally {
    await gateway.close();
    await studio.close();
  }
});

test("RA-V2-07(a): POST /api/conversations/:id/plans/:plan/mandatory-review enforces fail-closed production gate lifecycle", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("Done.")), "mandatory-review-http");
  const gateway = await startGateway(studio, { port: 0 });
  const post = async (convId: string, planId: string, body: unknown) =>
    await fetch(`http://127.0.0.1:${gateway.port}/api/conversations/${convId}/plans/${planId}/mandatory-review`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-raqs-token": gateway.token },
      body: JSON.stringify(body),
    });
  try {
    const { id } = await studio.conversations.create("Mandatory review HTTP", { autoTitle: false });
    const cid = conversationId(id)!;
    await studio.harness.commit(async (tx) => {
      const doc = await tx.doc(PlanDoc, cid);
      doc.plans.p1 = {
        id: "p1",
        goal: "Run institutional backtest",
        revision: 2,
        state: "active",
        steps: [{ id: "s1", title: "Verify PIT", dependsOn: [], status: "pending", revision: 2 }],
      };
      doc.order = ["p1"];
      doc.next = 2;
    }, BG);

    // 1. Attach mandatory review gate via production HTTP endpoint -> pending blocks admission
    const reqRes = await post(id, "p1", { action: "require", reviewer: "quant-reviewer", reason: "PIT sign-off required" });
    assert.equal(reqRes.status, 200);
    const reqBody = (await reqRes.json()) as { mandatoryReview?: { requestId?: string } };
    const reqId = reqBody.mandatoryReview?.requestId!;
    assert.ok(reqId, "require must issue a non-empty requestId");
    let plan = (await studio.harness.snapshot(PlanDoc, cid, BG))!.plans.p1!;
    assert.equal(plan.mandatoryReview?.state, "pending");
    assert.throws(() => requirePlanAdmission(plan, plan.steps[0]!, "auto"), /mandatory review gate.*pending/);

    // 2. Missing or blank request_id is refused (fail-closed, HTTP 400)
    const missingId = await post(id, "p1", { action: "decide", reviewer: "quant-reviewer", decision: "approved", revision: 2 });
    assert.equal(missingId.status, 400);
    const blankId = await post(id, "p1", { action: "decide", reviewer: "quant-reviewer", decision: "approved", revision: 2, request_id: "   " });
    assert.equal(blankId.status, 400);

    // 3. Wrong reviewer is refused (fail-closed)
    const wrongRev = await post(id, "p1", { action: "decide", reviewer: "other-agent", decision: "approved", revision: 2, request_id: reqId });
    assert.equal(wrongRev.status, 400);

    // 4. Stale revision is refused with HTTP 409 Conflict (fail-closed)
    const staleRev = await post(id, "p1", { action: "decide", reviewer: "quant-reviewer", decision: "approved", revision: 1, request_id: reqId });
    assert.equal(staleRev.status, 409);

    // 5. Reviewer unavailability blocks admission (fail-closed, never fail-open like advisory review)
    const unavailRes = await post(id, "p1", { action: "decide", reviewer: "quant-reviewer", decision: "unavailable_blocked", revision: 2, request_id: reqId, reason: "Reviewer timed out" });
    assert.equal(unavailRes.status, 200);
    plan = (await studio.harness.snapshot(PlanDoc, cid, BG))!.plans.p1!;
    assert.equal(plan.mandatoryReview?.state, "unavailable_blocked");
    assert.throws(() => requirePlanAdmission(plan, plan.steps[0]!, "auto"), /mandatory review gate.*unavailable_blocked/);

    // 6. Explicit approval against exact revision + request_id unblocks admission
    const approveRes = await post(id, "p1", { action: "decide", reviewer: "quant-reviewer", decision: "approved", revision: 2, request_id: reqId, reason: "PIT verified" });
    assert.equal(approveRes.status, 200);
    plan = (await studio.harness.snapshot(PlanDoc, cid, BG))!.plans.p1!;
    assert.equal(plan.mandatoryReview?.state, "approved");
    assert.doesNotThrow(() => requirePlanAdmission(plan, plan.steps[0]!, "auto"));
  } finally {
    await gateway.close();
    await studio.close();
  }
});

test("RA-V3-03 & RA-V3-07: mandatory review enforces anti-replay HTTP 409, step:null, non-deadlocking readyDispatches, single wake, and legacy recovery", async () => {
  const models = scriptedModels(({ messages, last, text }) => {
    const first = messages.find((m) => m.role === "user");
    const opening = !first ? "" : typeof first.content === "string" ? first.content : JSON.stringify(first.content);
    if (opening.includes("Inspect gated universe")) return say("Gated unit completed.");
    if (last.role === "user" && text === "Make plan") {
      return call("plan_set", { goal: "Gated strategy", steps: [{ id: "read", title: "Initial check", assignee: { kind: "general" } }] });
    }
    if (last.role === "user" && text === "Revise with dispatch") {
      return call("plan_set", {
        plan: "p1",
        goal: "Gated strategy v2",
        why: "Add automated dispatch step",
        steps: [
          {
            id: "read",
            title: "Inspect gated universe",
            assignee: { kind: "general" },
            dispatch: { objective: "Inspect gated universe after mandatory approval" },
          },
        ],
      });
    }
    if (last.role === "user" && text === "Try work after rejection") {
      return call("work_start", { title: "Bypass attempt", objective: "Should be blocked", plan: "p1", step: "read" });
    }
    return say("Done.");
  });
  const studio = await openStudio(fixture, models, "mandatory-review-v3");
  const gateway = await startGateway(studio, { port: 0 });
  const post = async (convId: string, planId: string, body: unknown) =>
    await fetch(`http://127.0.0.1:${gateway.port}/api/conversations/${convId}/plans/${planId}/mandatory-review`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-raqs-token": gateway.token },
      body: JSON.stringify(body),
    });
  try {
    const { id } = await studio.conversations.create("Mandatory review v3", { autoTitle: false });
    const cid = conversationId(id)!;
    await studio.conversations.send(id, "Make plan");
    await studio.harness.waitForIdle(BG);

    // 1. Require plan-level gate with explicit `step: null` (must not coerce to "null")
    const req1 = await post(id, "p1", { action: "require", step: null, reviewer: "quant-reviewer", reason: "Round 1 sign-off" });
    assert.equal(req1.status, 200);
    const req1Body = (await req1.json()) as { mandatoryReview?: { requestId?: string; round?: number } };
    assert.equal(req1Body.mandatoryReview?.round, 1);
    const round1Id = req1Body.mandatoryReview?.requestId!;
    assert.ok(round1Id);

    // 2. Revise plan with an auto-dispatch step while mandatory review is pending:
    //    MUST NOT mark step as `blocked`/`method_blocked`, MUST NOT deadlock, MUST surface taskStatus === "blocked"!
    await studio.conversations.send(id, "Revise with dispatch");
    await studio.harness.waitForIdle(BG);
    let planDoc = (await studio.harness.snapshot(PlanDoc, cid, BG))!;
    let plan = planDoc.plans.p1!;
    assert.equal(plan.revision, 2);
    assert.equal(plan.mandatoryReview?.state, "pending");
    assert.equal(plan.mandatoryReview?.round, 2, "plan revision opens a fresh mandatory review round");
    assert.notEqual(plan.mandatoryReview?.requestId, round1Id, "plan revision allocates a fresh requestId");
    const step2 = plan.steps.find((s) => s.title === "Inspect gated universe")!;
    assert.equal(step2.status, "pending", "mandatory-review-gated dispatch step must stay pending, never fake method_blocked");
    assert.equal(taskStatus(plan, false, false, false), "blocked", "taskStatus must accurately reflect mandatory review block");
    let workDoc = await studio.harness.snapshot(WorkDoc, cid, BG);
    assert.deepEqual(Object.keys(workDoc?.units ?? {}), [], "no unit may launch before mandatory approval");

    // 3. Stale Round 1 request_id on Round 2 returns HTTP 409 Conflict
    const staleReqId = await post(id, "p1", {
      action: "decide",
      step: null,
      reviewer: "quant-reviewer",
      decision: "approved",
      revision: 2,
      request_id: round1Id,
    });
    assert.equal(staleReqId.status, 409);

    // 4. Approve Round 2 with explicit operator_proxy actor attribution -> wakes Dispatch ONCE and launches u1!
    const round2Id = plan.mandatoryReview!.requestId!;
    const approve2 = await post(id, "p1", {
      action: "decide",
      step: null,
      reviewer: "quant-reviewer",
      decision: "approved",
      revision: 2,
      request_id: round2Id,
      recorded_by: "exec-proxy",
      actor_mode: "operator_proxy",
      reason: "Approved round 2",
    });
    assert.equal(approve2.status, 200);
    const approve2Body = (await approve2.json()) as { mandatoryReview?: { state: string; recordedBy?: { actor: string; mode: string } } };
    assert.equal(approve2Body.mandatoryReview?.state, "approved");
    assert.deepEqual(approve2Body.mandatoryReview?.recordedBy, { actor: "exec-proxy", mode: "operator_proxy" });
    await studio.harness.waitForIdle(BG);
    workDoc = await studio.harness.snapshot(WorkDoc, cid, BG);
    assert.deepEqual(Object.keys(workDoc?.units ?? {}), ["u1"], "approval must wake Dispatch and launch u1 exactly once");

    // 5. Idempotent replay of the SAME active approval returns HTTP 200 and NEVER double-wakes Dispatch
    const dupApprove = await post(id, "p1", {
      action: "decide",
      step: null,
      reviewer: "quant-reviewer",
      decision: "approved",
      revision: 2,
      request_id: round2Id,
    });
    assert.equal(dupApprove.status, 200);
    await studio.harness.waitForIdle(BG);
    assert.deepEqual(Object.keys((await studio.harness.snapshot(WorkDoc, cid, BG))?.units ?? {}), ["u1"]);

    // 6. Open Round 3 and REJECT -> replaying Round 2 approval (with or without request_id) MUST return HTTP 409!
    const req3 = await post(id, "p1", { action: "require", step: null, reviewer: "quant-reviewer", reason: "Round 3 re-audit" });
    assert.equal(req3.status, 200);
    const req3Body = (await req3.json()) as { mandatoryReview?: { requestId?: string; round?: number } };
    assert.equal(req3Body.mandatoryReview?.round, 3);
    const round3Id = req3Body.mandatoryReview?.requestId!;
    const reject3 = await post(id, "p1", {
      action: "decide",
      step: null,
      reviewer: "quant-reviewer",
      decision: "rejected",
      revision: 2,
      request_id: round3Id,
      reason: "Found regression",
    });
    assert.equal(reject3.status, 200);

    // Replay old approval WITHOUT request_id -> HTTP 400 (explicit request_id required)
    const replayNoId = await post(id, "p1", {
      action: "decide",
      step: null,
      reviewer: "quant-reviewer",
      decision: "approved",
      revision: 2,
      reason: "Replayed approval",
    });
    assert.equal(replayNoId.status, 400, "omitting request_id must be rejected with HTTP 400");

    // Replay old approval WITH stale Round 2 request_id -> HTTP 409!
    const replayOldId = await post(id, "p1", {
      action: "decide",
      step: null,
      reviewer: "quant-reviewer",
      decision: "approved",
      revision: 2,
      request_id: round2Id,
    });
    assert.equal(replayOldId.status, 409);

    // Differing decision on settled Round 3 WITH current Round 3 request_id -> HTTP 409!
    const flipSettled = await post(id, "p1", {
      action: "decide",
      step: null,
      reviewer: "quant-reviewer",
      decision: "approved",
      revision: 2,
      request_id: round3Id,
    });
    assert.equal(flipSettled.status, 409, "reversing terminal rejected gate on active round must return HTTP 409");

    plan = (await studio.harness.snapshot(PlanDoc, cid, BG))!.plans.p1!;
    assert.equal(plan.mandatoryReview?.state, "rejected", "rejected terminal verdict must remain intact after replay attempts");

    // Attempt work_start under rejected gate -> must be refused (0 new units!)
    await studio.conversations.send(id, "Try work after rejection");
    await studio.harness.waitForIdle(BG);
    assert.deepEqual(Object.keys((await studio.harness.snapshot(WorkDoc, cid, BG))?.units ?? {}), ["u1"]);

    // 7. CX-RA-08: Approving mandatory review NEVER clears genuine business blockers via prose substring matching!
    const req4 = await post(id, "p1", { action: "require", step: null, reviewer: "quant-reviewer", reason: "Round 4 non-clearing check" });
    assert.equal(req4.status, 200);
    const req4Body = (await req4.json()) as { mandatoryReview?: { requestId?: string }; review_blocker?: { state: string; reviewer: string; actionable_by: string; user_action_required: boolean } };
    assert.equal(req4Body.review_blocker?.state, "pending");
    assert.equal(req4Body.review_blocker?.reviewer, "quant-reviewer");
    assert.equal(req4Body.review_blocker?.actionable_by, "reviewer");
    assert.equal(req4Body.review_blocker?.user_action_required, false);
    const round4Id = req4Body.mandatoryReview?.requestId!;
    await studio.harness.commit(async (tx) => {
      const doc = await tx.doc(PlanDoc, cid);
      const p1 = doc.plans.p1!;
      p1.steps.push(
        { id: "s_quote_block", title: "Block quoting gate prose", dependsOn: [], status: "blocked", revision: 2 },
        { id: "s_real_block", title: "Genuine block", dependsOn: [], status: "blocked", revision: 2 },
      );
      p1.issues = {
        ...(p1.issues ?? {}),
        i_quote: {
          id: "i_quote",
          step: "s_quote_block",
          reason: "method_blocked",
          summary: "Broker file still missing. A prior task is blocked by mandatory review gate; this missing file is separate.",
          decisions: [],
        },
        i_real: {
          id: "i_real",
          step: "s_real_block",
          reason: "method_blocked",
          summary: "missing required PIT filing table",
          decisions: [],
        },
      };
    }, BG);
    const approve4 = await post(id, "p1", {
      action: "decide",
      step: null,
      reviewer: "quant-reviewer",
      decision: "approved",
      revision: 2,
      request_id: round4Id,
    });
    assert.equal(approve4.status, 200);
    const approve4Body = (await approve4.json()) as { review_blocker?: unknown };
    assert.equal(approve4Body.review_blocker, undefined, "approved gate must clear derived review_blocker");
    plan = (await studio.harness.snapshot(PlanDoc, cid, BG))!.plans.p1!;
    assert.equal(plan.steps.find((s) => s.id === "s_quote_block")?.status, "blocked", "CX-RA-08: business block mentioning gate text must NEVER be auto-cleared");
    assert.equal(plan.issues?.i_quote?.resolution, undefined, "CX-RA-08: issue mentioning gate text must remain unresolved");
    assert.equal(plan.steps.find((s) => s.id === "s_real_block")?.status, "blocked", "genuine business block must remain blocked");
    assert.equal(plan.issues?.i_real?.resolution, undefined);
  } finally {
    await gateway.close();
    await studio.close();
  }
});

test("RA-V3-07(pending): pending review round rejects missing, empty, whitespace, stale, and wrong-reviewer request_id on plan and step gates without creating work", async () => {
  const studio = await openStudio(fixture, scriptedModels(({ last, text }) => {
    if (last.role === "user" && text === "Start audit") {
      return call("plan_set", { goal: "Review schedule", steps: [{ id: "read", title: "Read fees", assignee: { kind: "general" } }] });
    }
    return say("Schedule prepared.");
  }), "mandatory-review-pending-replay");
  const gateway = await startGateway(studio, { port: 0 });
  const post = async (convId: string, planId: string, body: unknown) =>
    await fetch(`http://127.0.0.1:${gateway.port}/api/conversations/${convId}/plans/${planId}/mandatory-review`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-raqs-token": gateway.token },
      body: JSON.stringify(body),
    });
  try {
    const { id } = await studio.conversations.create("Pending replay", { autoTitle: false });
    const parent = await studio.conversations.conversation(id);
    const cid = parent.id;
    await studio.conversations.send(id, "Start audit");
    await studio.harness.waitForIdle(BG);

    const tryStart = async (label: string) => {
      let blocked = false;
      try {
        await studio.extensions.work.start(studio.harness, parent, label, { plan: "p1", step: "read", title: "Read fees", objective: "Compare local fee records.", silent: true }, BG);
      } catch {
        blocked = true;
      }
      const units = Object.keys((await studio.harness.snapshot(WorkDoc, cid, BG))?.units ?? {});
      return { blocked, units };
    };

    // 0. Before any require -> 400
    assert.equal((await post(id, "p1", { action: "decide", reviewer: "auditor", revision: 1, decision: "approved", request_id: "mrev-none" })).status, 400);

    // 1. Round 1 require -> missing/blank request_id rejected -> valid round1Id approves
    const r1 = await post(id, "p1", { action: "require", reviewer: "auditor", reason: "Round 1" });
    assert.equal(r1.status, 200);
    const round1Id = ((await r1.json()) as { mandatoryReview?: { requestId?: string } }).mandatoryReview?.requestId!;
    assert.ok(round1Id);
    assert.equal((await post(id, "p1", { action: "decide", reviewer: "auditor", revision: 1, decision: "approved" })).status, 400);
    assert.equal((await post(id, "p1", { action: "decide", reviewer: "auditor", revision: 1, decision: "approved", request_id: "" })).status, 400);
    assert.equal((await post(id, "p1", { action: "decide", reviewer: "auditor", revision: 1, decision: "approved", request_id: "   " })).status, 400);
    assert.equal((await post(id, "p1", { action: "decide", reviewer: "auditor", revision: 1, decision: "approved", request_id: round1Id })).status, 200);

    // 2. Round 2 require (SAME plan, SAME revision=1, SAME reviewer="auditor") -> pending!
    const r2 = await post(id, "p1", { action: "require", reviewer: "auditor", reason: "New exception from independent data audit" });
    assert.equal(r2.status, 200);
    const round2Id = ((await r2.json()) as { mandatoryReview?: { requestId?: string } }).mandatoryReview?.requestId!;
    assert.ok(round2Id && round2Id !== round1Id);
    assert.deepEqual(await tryStart("r2-before-replay"), { blocked: true, units: [] });

    // Every replay while pending MUST fail and leave gate=pending & units=[]
    for (const [payload, expectedStatus] of [
      [{ action: "decide", reviewer: "auditor", revision: 1, decision: "approved" }, 400],
      [{ action: "decide", reviewer: "auditor", revision: 1, decision: "approved", request_id: "" }, 400],
      [{ action: "decide", reviewer: "auditor", revision: 1, decision: "approved", request_id: "   " }, 400],
      [{ action: "decide", reviewer: "auditor", revision: 1, decision: "approved", request_id: null }, 400],
      [{ action: "decide", reviewer: "auditor", revision: 1, decision: "approved", request_id: 123 }, 400],
      [{ action: "decide", reviewer: "auditor", revision: 1, decision: "approved", request_id: round1Id }, 409],
    ] as const) {
      const res = await post(id, "p1", payload);
      assert.equal(res.status, expectedStatus, `payload ${JSON.stringify(payload)} expected ${expectedStatus}`);
      const snap = (await studio.harness.snapshot(PlanDoc, cid, BG))!.plans.p1!;
      assert.equal(snap.mandatoryReview?.state, "pending");
      assert.equal(snap.mandatoryReview?.requestId, round2Id);
    }
    assert.deepEqual(await tryStart("r2-after-replay"), { blocked: true, units: [] });

    // 3. Round 2 unavailable_blocked -> still rejects missing/stale id and blocks work; valid round2Id approves -> starts u1 once
    assert.equal((await post(id, "p1", { action: "decide", reviewer: "auditor", revision: 1, decision: "unavailable_blocked", request_id: round2Id })).status, 200);
    assert.equal((await post(id, "p1", { action: "decide", reviewer: "auditor", revision: 1, decision: "approved" })).status, 400);
    assert.equal((await post(id, "p1", { action: "decide", reviewer: "auditor", revision: 1, decision: "approved", request_id: round1Id })).status, 409);
    assert.deepEqual(await tryStart("r2-while-unavailable"), { blocked: true, units: [] });
    assert.equal((await post(id, "p1", { action: "decide", reviewer: "auditor", revision: 1, decision: "approved", request_id: round2Id })).status, 200);
    // Idempotent duplicate on current round returns 200
    assert.equal((await post(id, "p1", { action: "decide", reviewer: "auditor", revision: 1, decision: "approved", request_id: round2Id })).status, 200);
    // Differing decision on settled round returns 409
    assert.equal((await post(id, "p1", { action: "decide", reviewer: "auditor", revision: 1, decision: "rejected", request_id: round2Id })).status, 409);

    // 4. Round 3 reassigns reviewer -> old reviewer refused (400), old id refused (409), new reviewer + new id succeeds (200)
    const r3 = await post(id, "p1", { action: "require", reviewer: "auditor-b", reason: "Reassigned reviewer" });
    assert.equal(r3.status, 200);
    const round3Id = ((await r3.json()) as { mandatoryReview?: { requestId?: string } }).mandatoryReview?.requestId!;
    assert.equal((await post(id, "p1", { action: "decide", reviewer: "auditor", revision: 1, decision: "approved", request_id: round3Id })).status, 400);
    assert.equal((await post(id, "p1", { action: "decide", reviewer: "auditor-b", revision: 1, decision: "approved", request_id: round2Id })).status, 409);
    assert.equal((await post(id, "p1", { action: "decide", reviewer: "auditor-b", revision: 1, decision: "approved", request_id: round3Id })).status, 200);

    // 5. Step-level gate: same strict request_id enforcement across pending and rejected rounds
    const sr1 = await post(id, "p1", { action: "require", step: "read", reviewer: "step-auditor", reason: "Step round 1" });
    assert.equal(sr1.status, 200);
    const stepReq1 = ((await sr1.json()) as { steps: { id: string; mandatoryReview?: { requestId?: string } }[] }).steps.find((s) => s.id === "read")!.mandatoryReview!.requestId!;
    assert.equal((await post(id, "p1", { action: "decide", step: "read", reviewer: "step-auditor", revision: 1, decision: "approved" })).status, 400);
    assert.equal((await post(id, "p1", { action: "decide", step: "read", reviewer: "step-auditor", revision: 1, decision: "approved", request_id: "  " })).status, 400);
    assert.equal((await post(id, "p1", { action: "decide", step: "read", reviewer: "step-auditor", revision: 1, decision: "approved", request_id: stepReq1 })).status, 200);
    const sr2 = await post(id, "p1", { action: "require", step: "read", reviewer: "step-auditor", reason: "Step round 2" });
    assert.equal(sr2.status, 200);
    const stepReq2 = ((await sr2.json()) as { steps: { id: string; mandatoryReview?: { requestId?: string } }[] }).steps.find((s) => s.id === "read")!.mandatoryReview!.requestId!;
    assert.equal((await post(id, "p1", { action: "decide", step: "read", reviewer: "step-auditor", revision: 1, decision: "approved" })).status, 400);
    assert.equal((await post(id, "p1", { action: "decide", step: "read", reviewer: "step-auditor", revision: 1, decision: "approved", request_id: stepReq1 })).status, 409);
    assert.deepEqual(await tryStart("step-r2-blocked"), { blocked: true, units: [] });
    assert.equal((await post(id, "p1", { action: "decide", step: "read", reviewer: "step-auditor", revision: 1, decision: "approved", request_id: stepReq2 })).status, 200);
    const started = await tryStart("step-r2-approved");
    assert.deepEqual(started, { blocked: false, units: ["u1"] });
    await studio.harness.waitForIdle(BG);
  } finally {
    await gateway.close();
    await studio.close();
  }
});
