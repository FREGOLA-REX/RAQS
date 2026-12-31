import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { TaskId } from "@earendil-works/pi-durable";
import { conversationId } from "../src/agent/documents.ts";
import { holdPlanIssue, PlanDoc, planIssue } from "../src/agent/plan.ts";
import { readWorkResultPublication, UnitInfoDoc, WorkDoc } from "../src/agent/work.ts";
import { startGateway } from "../src/http/server.ts";
import type { JsonObject } from "../src/engine/client.ts";
import { call, openStudio, say, scriptedModels, startEngine } from "./support.ts";

const feeSchema = { type: "object", properties: { fee_bps: { type: "number" } }, required: ["fee_bps"], additionalProperties: false };
const requiredFee = { step: "source", item: "fees", acceptance: "Matches the frozen fee record schema", verify: "schema", required: true };

async function until<T>(read: () => Promise<T | undefined>, what: string) {
  for (const expires = Date.now() + 40_000; Date.now() < expires;) {
    const found = await read();
    if (found !== undefined) return found;
    await delay(40);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

for (const boundary of ["ready", "partial", "held", "legacy self-assignment"] as const) {
  const title = boundary === "ready" ? "a Schema-only handoff passes the exact source to the successor with zero coordinator model calls" : `a Schema-only publication reports to the coordinator when the handoff is ${boundary}`;
  test(title, { timeout: 90_000 }, async () => {
    await schemaHandoff(boundary);
  });
}

async function schemaHandoff(boundary: "ready" | "partial" | "held" | "legacy self-assignment") {
  const fixture = await startEngine();
  const release = Promise.withResolvers<void>();
  const coordinator: string[] = [];
  let beforeRead: string[] | undefined;
  let consumed = "";
  let consumedRef = "";
  const models = scriptedModels(async ({ messages, last, text, signal }) => {
    const first = JSON.stringify(messages.find(message => message.role === "user")?.content);
    if (first.includes("Work: Return frozen fees")) {
      if (last.role === "user") {
        await Promise.race([release.promise, new Promise<void>(resolve => signal?.addEventListener("abort", () => resolve(), { once: true }))]);
        return call("write", { path: "fees.json", content: '{"fee_bps":12}' });
      }
      if (last.role === "toolResult" && last.toolName === "write") {
        const path = /"workspace_path":"([^"]+)"/.exec(text)?.[1];
        assert.ok(path, text);
        return call("read", { path });
      }
      if (last.role === "toolResult" && last.toolName === "read") {
        const written = messages.findLast(message => message.role === "toolResult" && message.toolName === "write" && !message.isError);
        const raw = typeof written?.content === "string" ? written.content : written?.content.flatMap(part => part.type === "text" ? [part.text] : []).join("");
        const path = /"workspace_path":"([^"]+)"/.exec(raw ?? "")?.[1];
        assert.ok(path && !last.isError, text);
        return call("work_return", { main: path, items: [{ id: "fees", index: 0 }] });
      }
      return say("The original fee schedule is attached.");
    }
    if (first.includes("Work: Read frozen fees")) {
      if (last.role === "user") {
        beforeRead = [...coordinator];
        consumedRef = /work:\d+\/u\d+@\d+#file=0/.exec(text)?.[0] ?? "";
        assert.ok(consumedRef, text);
        return call("work_result", { unit: consumedRef });
      }
      if (last.role === "toolResult" && last.toolName === "work_result" && !last.isError) consumed = text;
      return say("I read the immutable fee record. It reports 12 bps.");
    }
    if (!first.includes("Schedule the fee handoff")) return say("");
    coordinator.push(text);
    if (last.role === "user" && text === "Schedule the fee handoff") return call("plan_set", { goal: "Verify the frozen fee", steps: [
      { id: "source", title: "Return frozen fees", assignee: { kind: "general" }, produces: [
        { id: "fees", description: "Fee schedule", schema: feeSchema },
        ...(boundary === "partial" ? [{ id: "calendar", description: "Trading calendar" }] : []),
      ],
        dispatch: { objective: "Write the original fee schedule.", returns: "files" } },
      { id: "check", title: "Read frozen fees", assignee: { kind: "general" }, inputs: { deliveries: [requiredFee] },
        dispatch: { objective: "Read the exact bound fee schedule and independently report the rate." } },
    ] });
    return say(text.includes('"Read frozen fees" done') ? "Synthesis: the independent reading confirms 12 bps." : "I scheduled the fee check.");
  });
  const studio = await openStudio(fixture, models, "coordinator-handoff");
  try {
    const chat = await studio.conversations.create("Fee handoff", { autoTitle: false });
    const id = conversationId(chat.id)!;
    await studio.conversations.send(chat.id, "Schedule the fee handoff");
    await until(async () => coordinator.length >= 2 && !await studio.conversations.busy(chat.id) ? true : undefined, "the planning turn to end");
    const baseline = [...coordinator];
    const producer = await until(async () => (await studio.harness.snapshot(WorkDoc, id, BG))?.units.u1, "the producer's assignment");
    if (boundary !== "ready") {
      await studio.harness.commit(async tx => {
        const plan = (await tx.doc(PlanDoc, id)).plans.p1!;
        if (boundary === "partial") (await tx.doc(UnitInfoDoc, conversationId(producer.conversation)!)).repairItems = ["fees"];
        if (boundary === "held") {
          const issue = planIssue(plan, id, "check", "needs_user", "Confirm the check's evidence source");
          holdPlanIssue(plan, issue.id, 1);
        }
        // Earlier persisted Plans can carry a dispatch on a self assignment. Plan authoring now rejects it.
        if (boundary === "legacy self-assignment") plan.steps[1]!.assignee = { kind: "self" };
      }, BG);
    }
    release.resolve();
    const successorRuns = boundary === "ready" || boundary === "partial";
    const notice = (title: string) => coordinator.find(message => message.includes(`"${title}" done`));
    await until(async () => {
      const work = (await studio.harness.snapshot(WorkDoc, id, BG))?.units;
      assert.ok(work?.u1?.status !== "failed" && work?.u2?.status !== "failed", JSON.stringify(work));
      return work?.u1?.resultRef && (!successorRuns || work.u2?.resultRef) ? work.u1.supervisor : undefined;
    }, "the immutable publication");
    const settled = (await studio.harness.snapshot(WorkDoc, id, BG))!.units.u1!;
    await studio.harness.waitForTask(settled.supervisor as TaskId, BG);
    if (successorRuns) await until(async () => notice("Read frozen fees"), "the coordinator's terminal synthesis");
    await studio.harness.waitForIdle(BG);
    const plan = (await studio.harness.snapshot(PlanDoc, id, BG))!.plans.p1!;
    const source = plan.steps[0]!;
    const receipt = source.delivery?.items?.[0];
    const work = (await studio.harness.snapshot(WorkDoc, id, BG))!.units;
    assert.equal(Object.keys(work).length, successorRuns ? 2 : 1);
    assert.equal(source.status, boundary === "partial" ? "partial" : "delivered");
    assert.equal(Object.keys(plan.issues ?? {}).length, boundary === "held" ? 1 : 0);
    assert.ok(receipt?.ref && receipt.sourceUnit === "u1");
    if (successorRuns) {
      assert.equal(consumedRef, receipt.ref);
      assert.match(consumed, /fee_bps.*12/);
    }
    if (boundary === "ready") {
      assert.deepEqual(beforeRead, baseline, JSON.stringify(coordinator));
      assert.ok(!notice("Return frozen fees"), "the handoff never wakes the coordinator");
      assert.equal(coordinator.length - baseline.length, 1, "only terminal synthesis called the coordinator after planning");
    } else {
      assert.ok(notice("Return frozen fees"), "the coordinator receives the source report");
    }
  } finally {
    release.resolve();
    await studio.close();
    await fixture.close();
  }
}

test("invalid named replacements preserve qualified inputs and consume only two durable reworks", { timeout: 100_000 }, async () => {
  const fixture = await startEngine();
  let fee: number | string = 12;
  const receipts: string[] = [];
  const rootNotices: string[] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    const first = messages.find(message => message.role === "user");
    const objective = first ? JSON.stringify(first.content) : "";
    if (objective.includes("Work: Publish fee schedule")) {
      if (last.role === "user") {
        return call("write", { path: "fees.json", content: JSON.stringify({ fee_bps: fee }) });
      }
      const write = messages.findLast(message => message.role === "toolResult" && message.toolName === "write" && !message.isError);
      const raw = typeof write?.content === "string" ? write.content : write?.content.flatMap(part => part.type === "text" ? [part.text] : []).join("");
      const path = /"workspace_path":"([^"]+)"/.exec(raw ?? "")?.[1];
      if (last.role === "toolResult" && last.toolName === "write") {
        assert.ok(path, text);
        return call("read", { path });
      }
      if (last.role === "toolResult" && last.toolName === "read") {
        assert.ok(path && !last.isError, text);
        return call("work_return", { main: path, items: [{ id: "fees", index: 0 }] });
      }
      return say("The requested fee record has been returned.");
    }
    if (objective.includes("Work: Audit fee original")) {
      if (last.role === "user") {
        const ref = /work:\d+\/u\d+@\d+#file=0/.exec(text)?.[0];
        assert.ok(ref, text);
        return call("work_result", { unit: ref });
      }
      if (last.role === "toolResult" && last.toolName === "work_result" && !last.isError) receipts.push(text);
      return say("The exact bound original was read.");
    }
    if (last.role === "user" && text === "Freeze a fee review") return call("plan_set", { goal: "Verify the fee record", steps: [
      { id: "source", title: "Publish fee schedule", assignee: { kind: "general" }, produces: [
        { id: "fees", description: "The numeric fee schedule", schema: feeSchema },
      ], dispatch: { objective: "Write and return the desk's fee schedule.", returns: "files" } },
      { id: "check", title: "Audit fee original", assignee: { kind: "general" }, inputs: { deliveries: [requiredFee] } },
    ] });
    if (last.role === "user") rootNotices.push(text);
    return say("Recorded the delivered evidence and outstanding limitations.");
  });
  const studio = await openStudio(fixture, models, "exact-issue-candidate");
  let gateway: Awaited<ReturnType<typeof startGateway>> | undefined;
  try {
    const entry = await studio.conversations.create("Fee replacement");
    const id = conversationId(entry.id)!;
    const plan = async () => (await studio.harness.snapshot(PlanDoc, id, BG))?.plans.p1;
    const work = async () => (await studio.harness.snapshot(WorkDoc, id, BG))?.units ?? {};
    await studio.conversations.send(entry.id, "Freeze a fee review");
    const original = await until(async () => {
      const current = await plan();
      assert.equal(Object.keys(current?.issues ?? {}).length, 0, JSON.stringify(current?.issues));
      return current?.steps[0]?.delivery?.items?.[0];
    }, "the first adoption");
    assert.equal(original.sourceUnit, "u1");
    await until(async () => rootNotices.find(note => note.includes('"Publish fee schedule" done')), "the coordinator report for a successor without automatic dispatch");
    fee = "88";
    gateway = await startGateway(studio, { port: 0 });
    const start = async (request: object) => {
      const response = await fetch(`http://127.0.0.1:${gateway!.port}/api/conversations/${id}/work`, {
        method: "POST", headers: { "x-raqs-token": gateway!.token, "Content-Type": "application/json" },
        body: JSON.stringify(request),
      });
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      return body as { name: string; conversation: string };
    };
    const request = { requestId: "replace", plan: "p1", step: "source", title: "Replace fee schedule", objective: "Use the same contract", replaces: "u1" };
    const attempts = await Promise.all([start(request), start(request)]);
    assert.deepEqual(attempts[0], attempts[1]);
    const issue = await until(async () => {
      const issue = Object.values((await plan())?.issues ?? {}).find(issue => issue.reason === "invalid_schema");
      return issue?.decisions.length === 3 ? issue : undefined;
    }, "two reworks and one escalation");
    const consumer = await start({ requestId: "consume-old", plan: "p1", step: "check", title: "Audit fee original", objective: "Read the exact older original." });
    await until(async () => receipts[0], "the downstream original read");
    const bound = (await studio.harness.snapshot(UnitInfoDoc, conversationId(consumer.conversation)!, BG))!.inputBinding!;
    assert.equal(bound.items[0]?.adopted?.evidence[0], original.ref);
    assert.match(receipts[0]!, /fee_bps.*12/);
    assert.equal((await plan())?.steps[0]?.delivery?.items?.[0]?.ref, original.ref);
    assert.deepEqual(issue.decisions.map(decision => decision.action), ["rework", "rework", "coordinate"]);
    assert.equal(new Set(issue.decisions.map(decision => decision.key)).size, 3);
    const starts = Object.values(await work()).filter(unit => unit.step === "source");
    assert.equal(starts.length, 4, JSON.stringify({ starts, issues: (await plan())?.issues }));
    assert.equal(starts.filter(unit => unit.origin.startsWith("plan-rework:")).length, 2);
    assert.equal(new Set(starts.map(unit => unit.attempt)).size, 4);
    const originalFile = await readWorkResultPublication(studio.harness, String(id), Number(/@(\d+)/.exec(original.ref)?.[1]), "u1", BG);
    assert.equal(originalFile.files[0]?.name, "fees.json");
    await until(async () => rootNotices.find(note => note.includes(issue.id)), "the exhausted budget to reach its coordinator");
    assert.equal(rootNotices.filter(note => note.includes(issue.id)).length, 1);
    assert.ok(!rootNotices.some(note => /Work unit u[234]\b/.test(note)));
    fee = 20;
    await start({ ...request, requestId: "qualified-replacement", replaces: "u4" });
    const adopted = await until(async () => {
      const item = (await plan())?.steps[0]?.delivery?.items?.[0];
      return item && item.ref !== original.ref ? item : undefined;
    }, "the qualified replacement to be adopted");
    assert.equal((await work())[consumer.name]?.status, "discarded");
    const rebound = await start({ requestId: "consume-new", plan: "p1", step: "check", title: "Audit fee original", objective: "Read the replacement." });
    await until(async () => receipts[1], "the replacement original read");
    assert.notEqual(rebound.conversation, consumer.conversation);
    assert.match(receipts[1]!, /fee_bps.*20/);
    const reboundBinding = (await studio.harness.snapshot(UnitInfoDoc, conversationId(rebound.conversation)!, BG))!.inputBinding!;
    assert.equal(reboundBinding.stepRevision, bound.stepRevision);
    assert.equal(reboundBinding.items[0]?.adopted?.evidence[0], adopted.ref);
    if (process.env.RAQS_PLAN_ISSUE_EVIDENCE) writeFileSync(join(process.env.RAQS_PLAN_ISSUE_EVIDENCE, "qualified-old-replacement.json"), JSON.stringify({
      original, issue, work: await work(), plan: await plan(), bound, reboundBinding, receipts, rootNotices, originalFile,
    }, null, 2));
  } finally {
    await gateway?.close();
    await studio.close();
    await fixture.close();
  }
});

test("a nested input conflict reaches its contract owner and gates both repair entrances", { timeout: 100_000 }, async () => {
  const fixture = await startEngine();
  const importOriginal = (file: string, contents: string) => {
    const path = join(fixture.root, file);
    writeFileSync(path, contents);
    return (JSON.parse(execFileSync("curl", ["--silent", "--show-error", "--fail", "--unix-socket", fixture.engine.client.socketPath,
      "-F", `file=@${path}`, "http://localhost/v1/resources"], { encoding: "utf8" })) as { report_id: string }).report_id;
  };
  const raw = importOriginal("approved-fees.txt", "The shared protocol charges 12 bp on both sides.");
  const conflict = importOriginal("separate-desk.txt", "A separate desk uses 16 bp and excludes transfer fees.");
  const read = { step: "source", item: "fees", acceptance: "States the approved shared measurement convention", required: true };
  const rootSteps = (title = "Shared cost rule", added?: string): JsonObject[] => [
    { id: "source", title, assignee: { kind: "self" }, produces: [{ id: "fees", description: "Approved fee schedule" }, ...(added ? [{ id: "transfer-fees", description: added }] : [])] },
    { id: "delegate", title: "Coordinate a desk inspection", assignee: { kind: "general" }, inputs: { deliveries: [read] }, dispatch: { objective: "Inspect the shared fees and ask a separate Work to reconcile the two desks." } },
    { id: "dependent", title: "Read the shared rule", assignee: { kind: "general" }, inputs: { deliveries: [read] } },
    { id: "independent", title: "Verify the date vocabulary", assignee: { kind: "self" } },
    { id: "independent-worker", title: "Record the units", assignee: { kind: "general" } },
  ];
  let issueId = "";
  let plannerChangesContract = false;
  const notifications: string[] = [];
  const intermediate: string[] = [];
  const refusals: string[] = [];
  const model = scriptedModels(({ messages, last, text }) => {
    const first = messages.find(message => message.role === "user");
    const objective = first ? JSON.stringify(first.content) : "";
    const from = last.role === "toolResult" ? last.toolName : "";
    if (objective.includes("Repair issue-") && objective.includes("The request:")) {
      if (last.role === "user") return call("plan_propose", { goal: "Reconcile costs", steps: rootSteps("Shared fee schedule", plannerChangesContract ? "The separate transfer fee treatment for this comparison" : undefined), rationale: "Specify the affected production contract." });
      return say("Proposal delivered.");
    }
    if (objective.includes("Work: Coordinate a desk inspection")) {
      if (last.role === "user" && text.startsWith("Work:")) return call("artifact_read", { artifact_id: raw, section: "/pages/0/text" });
      if (from === "artifact_read") return call("plan_set", { goal: "Find why two desks disagree", steps: [
        { id: "investigate", title: "Check the second desk", assignee: { kind: "general" }, dispatch: { objective: `Compare the separately available desk record ${conflict} with the enclosing Work's adopted reference ${raw}.` } },
      ] });
      if (last.role === "user") intermediate.push(text);
      return say("The local inspection completed its assigned check.");
    }
    if (objective.includes("Work: Check the second desk")) {
      if (last.role === "user") return call("artifact_read", { artifact_id: conflict, section: "/pages/0/text" });
      if (from === "artifact_read" && last.role === "toolResult" && !last.isError) return call("work_exception", {
        reason: "scope_conflict", original: raw, evidence: [conflict], summary: "The desk applies 16 bp and excludes transfer fees, while the shared convention charges 12 bp. The common cost owner must choose a scope before comparison.",
      });
      return say("The second desk's policy is reported.");
    }
    if (objective.startsWith('"Work:')) return say("This assignment had no conflict.");
    if (last.role === "user" && text.startsWith("Compare two desk conventions")) return call("plan_set", { goal: "Reconcile costs", steps: rootSteps() });
    if (from === "plan_set" && !issueId) return call("plan_deliver", { plan: "p1", step: "independent", status: "delivered", summary: "The reports use basis points.", evidence: [conflict] });
    if (from === "plan_deliver" && !issueId && !text.includes("charges 12 bp")) return call("plan_deliver", { plan: "p1", step: "source", status: "delivered", summary: "The shared protocol charges 12 bp.", evidence: [], items: [{ id: "fees", ref: raw, summary: "The shared protocol charges 12 bp.", accepted_for: ["delegate", "dependent"] }] });
    if (last.role === "user" && text.includes("Plan p1/source needs your decision")) {
      notifications.push(text);
      issueId = /issue-[a-f0-9]{24}/.exec(text)?.[0] ?? "";
      return say("The discrepancy belongs to the shared cost contract.");
    }
    if (last.role === "user" && text === "Change only the title") return call("plan_set", { plan: "p1", goal: "Reconcile costs", steps: rootSteps("Cosmetic label"), repair: { issue: issueId, why: "Name the discrepancy more clearly." } });
    if (last.role === "user" && text === "Run the Planner repair") return call("plan_make", { plan: "p1", goal: "Reconcile costs", request: "Repair the shared fee contract and keep the other scopes.", repair: { issue: issueId, why: "Treat the transfer fee explicitly." } });
    if (last.role === "user" && text === "Ask about the private cost scope") return call("ask_user", { plan: "p1", issue: issueId, needs_user: true, question: "Which of the two desk policies is authorized for this comparison?" });
    return say("The repair decision is recorded.");
  });
  const studio = await openStudio(fixture, model, "cross-scope-issues");
  try {
    const entry = await studio.conversations.create("Cross-scope repair");
    const owner = conversationId(entry.id)!;
    const root = await studio.conversations.conversation(entry.id);
    const plan = async () => (await studio.harness.snapshot(PlanDoc, owner, BG))!.plans.p1!;
    await studio.conversations.send(entry.id, `Compare two desk conventions from ${raw} and ${conflict}`);
    await studio.harness.waitForIdle(BG);
    await until(async () => {
      if (issueId) return issueId;
      const branches = (await studio.harness.snapshot(WorkDoc, owner, BG))?.units;
      const outer = Object.values(branches ?? {}).find(work => work.step === "delegate" && ["done", "blocked", "failed"].includes(work.status));
      if (outer) {
        const outerId = conversationId(outer.conversation)!;
        const branch = await studio.harness.conversation(outerId, BG);
        const context = (await branch!.context(BG)).messages.filter(message => message.role !== "system");
        const units = (await studio.harness.snapshot(WorkDoc, outerId, BG))?.units ?? {};
        const nested = await Promise.all(Object.values(units).map(async unit => (await (await studio.harness.conversation(conversationId(unit.conversation)!, BG))!.context(BG)).messages.filter(message => message.role !== "system")));
        assert.ok(Object.values((await plan()).issues ?? {}).length, JSON.stringify({ context, units, nested }));
      }
      return undefined;
    }, "the direct owner notification");
    assert.equal(notifications.length, 1);
    assert.ok(!intermediate.some(item => item.includes(issueId) || item.includes("needs your decision")));
    assert.equal((await plan()).issues?.[issueId]?.original?.ref, raw);
    assert.equal((await plan()).steps.find(step => step.id === "independent")?.status, "delivered");

    await studio.conversations.send(entry.id, "Ask about the private cost scope");
    const question = await until(async () => (await studio.harness.snapshot(UnitInfoDoc, owner, BG))?.question, "the scoped question");
    const start = (step: string, key: string) => studio.extensions.work.start(studio.harness, root, key, { plan: "p1", step, title: "Read", objective: "Check the named contract." }, BG);
    await assert.rejects(start("dependent", "held"), /waiting for the user's answer/);
    const independent = await start("independent-worker", "continues");
    assert.ok(independent.name);
    await studio.harness.waitForIdle(BG);
    await studio.conversations.send(entry.id, "Use the shared policy and describe the other policy as a separate observation.", { question: question.id });
    await until(async () => !(await plan()).issues?.[issueId]?.hold ? true : undefined, "release of the matching hold");
    await studio.harness.waitForIdle(BG);

    const runRevision = async (request: string, tool: string) => {
      const results = async () => (await root.context(BG)).messages.filter(message => message.role === "toolResult" && message.toolName === tool);
      const offset = (await results()).length;
      await studio.conversations.send(entry.id, request);
      await studio.harness.waitForIdle(BG);
      const receipt = (await results()).at(offset);
      assert.ok(receipt?.role === "toolResult", JSON.stringify((await root.context(BG)).messages.filter(message => message.role !== "system").slice(-12)));
      return receipt;
    };
    const mustRefuse = async (request: string, tool: string) => {
      const receipt = await runRevision(request, tool);
      const reason = receipt.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
      assert.equal(receipt.isError, true, reason);
      refusals.push(reason);
    };
    await mustRefuse("Change only the title", "plan_set");
    await mustRefuse("Run the Planner repair", "plan_make");
    assert.equal((await plan()).revision, 1);
    assert.deepEqual(refusals.map(text => /must change an execution contract/.test(text)), [true, true]);
    plannerChangesContract = true;
    const accepted = await runRevision("Run the Planner repair", "plan_make");
    assert.equal(accepted.isError, false, JSON.stringify(accepted.content));
    const revised = await until(async () => (await plan()).revision === 2 ? await plan() : undefined, "one causal replan");
    assert.equal(revised.steps.find(step => step.id === "source")?.delivery?.items?.[0]?.ref, raw);
    assert.equal(revised.steps.find(step => step.id === "delegate")?.revision, 1);
    assert.equal(revised.steps.find(step => step.id === "independent")?.status, "delivered");
    assert.deepEqual(revised.issues?.[issueId]?.decisions.map(decision => decision.action), ["coordinate", "replan"]);
    await mustRefuse("Run the Planner repair", "plan_make");
    assert.match(refusals[2]!, /has used its one repair revision/);
    if (process.env.RAQS_PLAN_ISSUE_EVIDENCE) writeFileSync(join(process.env.RAQS_PLAN_ISSUE_EVIDENCE, "cross-scope-repair.json"), JSON.stringify({
      notifications, intermediate, refusals, question, revised, root: (await root.context(BG)).messages.filter(message => message.role !== "system"),
    }, null, 2));
  } finally {
    await studio.close();
    await fixture.close();
  }
});
