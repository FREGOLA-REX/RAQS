// The user's own conversation asks with ask_user (platform design §191): the question is kept on the conversation,
// the turn ends there, the page reads it with the conversation's work, and the user's next message answers it, chosen
// or written, tied to it for the model. Before §191 ask_user refused here, and the question was left in prose.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { conversationId, ConversationsDoc } from "../src/agent/documents.ts";
import { PlanDoc } from "../src/agent/plan.ts";
import { UnitInfoDoc, WorkDoc } from "../src/agent/work.ts";
import { startGateway } from "../src/http/server.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

async function until(check: () => Promise<boolean>, what: string, ms = 60_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await delay(50);
  }
}

const SETTINGS = "Run both SSE 50 studies at ¥1,000,000, 5 bp commission with a ¥5 minimum, 2 bp slippage, stamp duty on sells, four experiments each?";

test("the conversation's question is read with its work and the next message answers it", async () => {
  const seen: string[] = [];
  const models = scriptedModels(({ last, text }) => {
    if (last.role !== "user") return say("Asked.");
    seen.push(text);
    if (text.startsWith("Answer to your question")) return say("Starting with those settings.");
    return call("ask_user", { question: SETTINGS, options: ["Use these settings", "Change the costs"], recommended: "Use these settings", why: "They match A-share retail costs" });
  });
  const studio = await openStudio(fixture, models, "conversation-question");
  const gateway = await startGateway(studio, { port: 0 });
  const api = async (path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${gateway.port}${path}`, { method: body === undefined ? "GET" : "POST", headers: { "x-raqs-token": gateway.token, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  type Read = { question: { id: number; text: string; options: string[]; recommended?: string; why?: string; answered: boolean } | null; decided: { question: string; choice: string; by: string } | null };
  const read = async () => (await api(`/api/conversations/${id}/work`)).body as unknown as Read;
  const { id } = await studio.conversations.create();
  // Under Auto, the default, a question with a recommendation is taken at once; asking for approval waits for the user.
  await studio.conversations.update(id, { decisions: "approve" });
  try {
    await studio.conversations.send(id, "Two parallel SSE 50 studies, then an evidence review.");
    await until(async () => (await read()).question !== null && !(await studio.conversations.busy(id)), "the question and the turn's end");
    const open = (await read()).question!;
    assert.deepEqual([open.id, open.text, open.options, open.recommended, open.why, open.answered], [1, SETTINGS, ["Use these settings", "Change the costs"], "Use these settings", "They match A-share retail costs", false], "the settings themselves are in the question");
    assert.equal((await api(`/api/conversations/${id}/messages`, { text: "Use these settings", question_id: 2 })).status, 400, "only the open question is answered");
    assert.equal((await api(`/api/conversations/${id}/messages`, { text: "Use these settings", question_id: 1 })).status, 200);
    await until(async () => seen.length === 2 && !(await studio.conversations.busy(id)), "the answer to reach the model");
    assert.equal(seen[1], `Answer to your question "${SETTINGS}": Use these settings`, "the model reads the answer tied to its question");
    const after = await read();
    assert.equal(after.question, null);
    assert.deepEqual([after.decided?.choice, after.decided?.by], ["Use these settings", "user"]);
    assert.equal((await api(`/api/conversations/${id}/messages`, { text: "Use these settings", question_id: 1 })).status, 400, "an answered question is not answered again");
  } finally {
    await gateway.close();
    await studio.close();
  }
});

test("T1-01/T1-02: a plain follow-up without question_id runs independently without closing the open card; explicit question_id settles it and invalid/duplicate/unscoped skips are rejected", async () => {
  const seen: string[] = [];
  const QUESTION = "Which window: 2023 to 2026, or 2020 to 2026?";
  const models = scriptedModels(({ last, text }) => {
    if (last.role !== "user") return say("Asked.");
    seen.push(text);
    if (seen.length === 1) return call("ask_user", { question: QUESTION, options: ["2023 to 2026", "2020 to 2026"], recommended: "2020 to 2026", why: "More regimes" });
    if (text.startsWith("Answer to your question")) return say("Running on the chosen window.");
    return say("Answered the side question without closing the pending choice.");
  });
  const studio = await openStudio(fixture, models, "conversation-question-explicit");
  const gateway = await startGateway(studio, { port: 0 });
  const api = async (path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${gateway.port}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "x-raqs-token": gateway.token, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  try {
    const { id } = await studio.conversations.create();
    const convId = conversationId(id)!;
    await studio.conversations.update(id, { decisions: "approve" });
    await studio.conversations.send(id, "Measure momentum on SSE 50.");
    await until(async () => seen.length === 1 && !(await studio.conversations.busy(id)), "the open question");
    const open = (await studio.harness.snapshot(UnitInfoDoc, convId, BG))!.question!;
    assert.deepEqual([open.id, open.answered], [1, false]);

    // T1-01: plain message without question_id runs as an independent turn and leaves the open card intact.
    await studio.conversations.send(id, "What benchmark will you compare against?");
    await until(async () => seen.length === 2 && !(await studio.conversations.busy(id)), "the independent side turn");
    assert.equal(seen[1], "What benchmark will you compare against?", "plain message is not rewritten as an answer to the open question");
    const stillOpen = (await studio.harness.snapshot(UnitInfoDoc, convId, BG))!.question!;
    assert.deepEqual([stillOpen.id, stillOpen.answered, stillOpen.decided], [1, false, undefined], "pending clarification card remains open");
    assert.equal(((await api(`/api/conversations/${id}/work`)).body.question as { id: number } | null)?.id, 1);

    // T1-02: skip without question_id and wrong/stale question_id are rejected cleanly without touching the open card.
    await assert.rejects(studio.conversations.send(id, "", { skip: true }), /Skip the current question by its id/);
    assert.equal((await api(`/api/conversations/${id}/messages`, { skip: true })).status, 400);
    await assert.rejects(studio.conversations.send(id, "2020 to 2026", { question: 99 }), /question changed or was already answered/);
    assert.equal((await api(`/api/conversations/${id}/messages`, { text: "2020 to 2026", question_id: 99 })).status, 400);
    assert.equal((await studio.harness.snapshot(UnitInfoDoc, convId, BG))!.question!.answered, false);

    // Explicit question_id settles the open card cleanly.
    await studio.conversations.send(id, "Use 2021 to 2026 instead", { question: open.id });
    await until(async () => seen.length === 3 && !(await studio.conversations.busy(id)), "the explicit answer");
    assert.equal(seen[2], `Answer to your question "${QUESTION}": Use 2021 to 2026 instead`);
    const settled = (await studio.harness.snapshot(UnitInfoDoc, convId, BG))!.question!;
    assert.deepEqual([settled.answered, settled.decided?.by, settled.decided?.choice], [true, "user", "Use 2021 to 2026 instead"]);

    // Duplicate question_id submission is rejected cleanly.
    await assert.rejects(studio.conversations.send(id, "2020 to 2026", { question: open.id }), /question changed or was already answered/);
    assert.equal((await api(`/api/conversations/${id}/messages`, { text: "2020 to 2026", question_id: open.id })).status, 400);
  } finally {
    await gateway.close();
    await studio.close();
  }
});

test("T1-03: Plan revision r1 -> r2 while r1 approval card is open prevents plain side messages and late r1 answers from approving r1 or r2", async () => {
  const models = scriptedModels(({ last, text }) => {
    if (last.role === "user" && text === "Draft momentum plan") {
      return call("plan_set", { goal: "Test momentum", steps: [{ id: "base", title: "Run baseline" }] });
    }
    if (last.role === "toolResult" && last.toolName === "plan_set" && text.includes("revision 1")) {
      return call("ask_user", { plan: "p1", question: "Approve revision 1 of the plan?" });
    }
    if (last.role === "user" && text === "Add a 60-day check without asking yet") {
      return call("plan_set", {
        plan: "p1",
        why: "Add a 60-day variant before approval.",
        goal: "Test momentum",
        steps: [
          { id: "base", title: "Run baseline" },
          { id: "sixty", title: "Run 60-day variant" },
        ],
      });
    }
    if (last.role === "user" && text === "Now ask for approval of revision 2") {
      return call("ask_user", { plan: "p1", question: "Approve revision 2 of the plan?" });
    }
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "conversation-question-plan-rev");
  const gateway = await startGateway(studio, { port: 0 });
  const api = async (path: string) => {
    const response = await fetch(`http://127.0.0.1:${gateway.port}${path}`, { headers: { "x-raqs-token": gateway.token } });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  try {
    const { id } = await studio.conversations.create();
    const convId = conversationId(id)!;
    await studio.conversations.update(id, { decisions: "plan" });
    await studio.conversations.send(id, "Draft momentum plan");
    await until(async () => (await studio.harness.snapshot(UnitInfoDoc, convId, BG))?.question?.planRevision === 1 && !(await studio.conversations.busy(id)), "r1 approval card");
    const r1Card = (await studio.harness.snapshot(UnitInfoDoc, convId, BG))!.question!;
    assert.deepEqual([r1Card.id, r1Card.plan, r1Card.planRevision, r1Card.answered], [1, "p1", 1, false]);
    assert.equal(((await api(`/api/conversations/${id}/work`)).body.question as { id: number } | null)?.id, 1, "live r1 card is visible on /work");

    // Plain side message without question_id moves p1 from r1 -> r2 and must NOT approve r1.
    await studio.conversations.send(id, "Add a 60-day check without asking yet");
    await until(async () => (await studio.harness.snapshot(PlanDoc, convId, BG))?.plans.p1?.revision === 2 && !(await studio.conversations.busy(id)), "plan revision 2");
    assert.equal((await studio.harness.snapshot(ConversationsDoc, BG))?.items[id]?.decisions, "plan", "plain side message does not leave Plan mode");
    assert.equal((await studio.harness.snapshot(PlanDoc, convId, BG))?.plans.p1?.approval?.revision, undefined, "plain side message does not approve r1 or r2");
    // All read surfaces must hide the stale r1 question instead of showing a zombie card.
    // (In Plan mode, p1 itself still awaits approval of r2, so T1-03b verifies task_status !== "needs_you" outside Plan mode.)
    assert.equal((await api(`/api/conversations/${id}/work`)).body.question, null, "stale r1 card is hidden on /work");

    // Late r1 answer while r1 card is stale against r2 is rejected and must NOT approve r2.
    await assert.rejects(studio.conversations.send(id, "Run on Auto", { question: r1Card.id }), /plan changed since the question was asked/);
    assert.equal((await studio.harness.snapshot(ConversationsDoc, BG))?.items[id]?.decisions, "plan", "late r1 answer must not switch to Auto");
    assert.equal((await studio.harness.snapshot(PlanDoc, convId, BG))?.plans.p1?.approval?.revision, undefined, "late r1 answer must not approve r2");

    // Agent can cleanly supersede the stale r1 card with a fresh r2 approval question; late r1 still fails, r2 succeeds.
    await studio.conversations.send(id, "Now ask for approval of revision 2");
    await until(async () => (await studio.harness.snapshot(UnitInfoDoc, convId, BG))?.question?.planRevision === 2 && !(await studio.conversations.busy(id)), "r2 approval card");
    const r2Card = (await studio.harness.snapshot(UnitInfoDoc, convId, BG))!.question!;
    assert.deepEqual([r2Card.id, r2Card.planRevision, r2Card.answered], [2, 2, false]);
    assert.equal(((await api(`/api/conversations/${id}/work`)).body.question as { id: number } | null)?.id, 2, "fresh r2 card is visible on /work");
    await assert.rejects(studio.conversations.send(id, "Run on Auto", { question: r1Card.id }), /question changed or was already answered/);
    await studio.conversations.send(id, "Run on Auto", { question: r2Card.id });
    assert.equal((await studio.harness.snapshot(ConversationsDoc, BG))?.items[id]?.decisions, "auto");
    assert.equal((await studio.harness.snapshot(PlanDoc, convId, BG))?.plans.p1?.approval?.revision, 2);
  } finally {
    await gateway.close();
    await studio.close();
  }
});

test("T1-03b: a stale r1 plan-scoped question is hidden from /work and /tasks and never blocks root acceptance on r2", async () => {
  let evidencePath = "";
  const models = scriptedModels(({ last, text }) => {
    if (last.role === "user" && text === "Draft r1 then ask step approval") {
      return call("plan_set", { goal: "Check SSE 50 baseline", steps: [{ id: "base", title: "Run baseline", assignee: { kind: "self" } }] });
    }
    if (last.role === "toolResult" && last.toolName === "plan_set" && text.includes("revision 1")) {
      return call("ask_user", { plan: "p1", step: "base", question: "Approve running baseline on r1?" });
    }
    if (last.role === "user" && text === "Revise to r2 without executing yet") {
      return call("plan_set", {
        plan: "p1",
        why: "Switch to self-contained r2 scope.",
        goal: "Check SSE 50 baseline",
        steps: [{ id: "base", title: "Run self-contained baseline", assignee: { kind: "self" } }],
      });
    }
    if (last.role === "user" && text === "Finish and accept r2") {
      return call("write", { path: "baseline.md", content: "SSE 50 baseline verified: coverage 100%." });
    }
    if (last.role === "toolResult" && last.toolName === "write") {
      evidencePath = /"workspace_path":"([^"]+)"/.exec(text)?.[1] ?? evidencePath;
      return call("plan_deliver", { plan: "p1", step: "base", status: "delivered", summary: "Baseline completed.", evidence: [`file:${evidencePath}`] });
    }
    if (last.role === "toolResult" && last.toolName === "plan_deliver" && text.includes("[delivered] base") && !text.includes('"acceptance"')) {
      return fauxAssistantMessage(
        [
          fauxText("Self-contained r2 baseline completed cleanly."),
          fauxToolCall("plan_deliver", {
            plan: "p1",
            revision: 2,
            accept: { conclusion: "Self-contained r2 baseline completed cleanly.", limitations: [], delivery: { kind: "answer" } },
          }),
        ],
        { stopReason: "toolUse" },
      );
    }
    return say("Done.");
  });
  const studio = await openStudio(fixture, models, "conversation-question-stale-accept");
  const gateway = await startGateway(studio, { port: 0 });
  const get = async (path: string) => {
    const response = await fetch(`http://127.0.0.1:${gateway.port}${path}`, { headers: { "x-raqs-token": gateway.token } });
    return (await response.json()) as Record<string, unknown>;
  };
  try {
    const { id } = await studio.conversations.create(undefined, { autoTitle: false });
    const convId = conversationId(id)!;
    await studio.conversations.update(id, { decisions: "approve" });
    await studio.conversations.send(id, "Draft r1 then ask step approval");
    await until(async () => (await studio.harness.snapshot(UnitInfoDoc, convId, BG))?.question?.planRevision === 1 && !(await studio.conversations.busy(id)), "r1 step-approval question open");
    assert.equal(((await get(`/api/conversations/${id}/work`)).question as { id: number } | null)?.id, 1);

    // Move conversation to Auto and revise p1 to r2 while the r1 step-approval card remains unanswered in UnitInfoDoc.
    await studio.conversations.update(id, { decisions: "auto" });
    await studio.conversations.send(id, "Revise to r2 without executing yet");
    await until(async () => (await studio.harness.snapshot(PlanDoc, convId, BG))?.plans.p1?.revision === 2 && !(await studio.conversations.busy(id)), "plan revision 2");
    // Before acceptance: stale r1 question must NOT leak to /work or mark r2 as needs_you on /tasks!
    assert.equal((await get(`/api/conversations/${id}/work`)).question, null, "stale r1 step card is hidden on /work");
    const midTasks = (await get(`/api/conversations/${id}/tasks`)).tasks as { id: string; task_status: string }[];
    assert.notEqual(midTasks.find((item) => item.id === "p1")?.task_status, "needs_you", "stale r1 step card must not mark r2 as needs_you");

    // Now deliver and accept r2 while raw UnitInfoDoc still holds the unanswered r1 card.
    await studio.conversations.send(id, "Finish and accept r2");
    await studio.harness.waitForIdle(BG);

    const plan = (await studio.harness.snapshot(PlanDoc, convId, BG))!.plans.p1!;
    assert.equal(plan.revision, 2);
    assert.equal(plan.acceptances?.at(-1)?.revision, 2, "stale r1 question must NOT block root acceptance on r2");
    const storedQ = (await studio.harness.snapshot(UnitInfoDoc, convId, BG))!.question!;
    assert.deepEqual([storedQ.plan, storedQ.planRevision, storedQ.answered], ["p1", 1, false]);

    assert.equal((await get(`/api/conversations/${id}/work`)).question, null);
    const doneTasks = (await get(`/api/conversations/${id}/tasks`)).tasks as { id: string; task_status: string }[];
    assert.equal(doneTasks.find((item) => item.id === "p1")?.task_status, "completed");
  } finally {
    await gateway.close();
    await studio.close();
  }
});

test("sibling branch continues executing and delivering unaffected while a conversation clarification question is open", async () => {
  const release = Promise.withResolvers<void>();
  const models = scriptedModels(async ({ messages, last, text, signal }) => {
    const first = messages.find((message) => message.role === "user");
    const opening = typeof first?.content === "string" ? first.content : JSON.stringify(first?.content ?? "");
    if (opening.startsWith("Work: Independent data check")) {
      await Promise.race([release.promise, new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }))]);
      return say("Independent branch delivered: SSE 50 coverage verified.");
    }
    if (last.role === "user" && text === "Start sibling work then ask") {
      return call("work_start", { title: "Independent data check", objective: "Verify SSE 50 coverage independently." });
    }
    if (last.role === "toolResult" && last.toolName === "work_start") {
      return call("ask_user", { question: "Include turnover penalty?", options: ["Yes", "No"], needs_user: true });
    }
    return say("Recorded.");
  });
  const studio = await openStudio(fixture, models, "conversation-question-sibling");
  try {
    const { id } = await studio.conversations.create();
    const convId = conversationId(id)!;
    await studio.conversations.send(id, "Start sibling work then ask");
    await until(async () => (await studio.harness.snapshot(UnitInfoDoc, convId, BG))?.question?.id === 1 && Boolean((await studio.harness.snapshot(WorkDoc, convId, BG))?.units.u1), "sibling started and clarification open");
    release.resolve();
    await until(async () => (await studio.harness.snapshot(WorkDoc, convId, BG))?.units.u1?.status === "done", "sibling branch delivers while question is open");
    const unit = (await studio.harness.snapshot(WorkDoc, convId, BG))!.units.u1!;
    assert.match(unit.summary ?? "", /Independent branch delivered/);
    const q = (await studio.harness.snapshot(UnitInfoDoc, convId, BG))!.question!;
    assert.deepEqual([q.id, q.answered], [1, false], "sibling delivery does not close the open clarification card");
  } finally {
    release.resolve();
    await studio.close();
  }
});

test("a question can be skipped: the model is told to go on, or that an answer only the user can give stays theirs (X1)", async () => {
  const seen: string[] = [];
  let askOnly = false;
  const models = scriptedModels(({ last, text }) => {
    if (last.role !== "user") return say("Asked.");
    seen.push(text);
    if (text.startsWith("You asked")) return say("Noted.");
    return askOnly
      ? call("ask_user", { question: "Which account should the strategy trade in?", needs_user: true })
      : call("ask_user", { question: SETTINGS, options: ["Use these settings", "Change the costs"], recommended: "Use these settings", why: "They match A-share retail costs" });
  });
  const studio = await openStudio(fixture, models, "conversation-question-skip");
  const gateway = await startGateway(studio, { port: 0 });
  const api = async (path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${gateway.port}${path}`, { method: body === undefined ? "GET" : "POST", headers: { "x-raqs-token": gateway.token, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  type Read = { question: { id: number } | null; decided: { choice: string; by: string; skipped?: boolean; needsUser?: boolean } | null };
  const read = async (id: string) => (await api(`/api/conversations/${id}/work`)).body as unknown as Read;
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.update(id, { decisions: "approve" });
    await studio.conversations.send(id, "Two parallel SSE 50 studies, then an evidence review.");
    await until(async () => (await read(id)).question !== null && !(await studio.conversations.busy(id)), "the question");
    assert.equal((await api(`/api/conversations/${id}/messages`, { skip: true })).status, 400, "a skip names the question");
    assert.equal((await api(`/api/conversations/${id}/messages`, { skip: true, question_id: 1 })).status, 200);
    await until(async () => seen.length === 2 && !(await studio.conversations.busy(id)), "the skip to reach the model");
    assert.equal(seen[1], `You asked "${SETTINGS}", and the user skipped it. Go on with your own judgment (your recommendation, if you gave one) and say in your answer what you chose.`);
    const skipped = (await read(id)).decided!;
    assert.deepEqual([skipped.choice, skipped.by, skipped.skipped, skipped.needsUser], ["Skipped", "user", true, undefined]);
    const entries = (await (await studio.conversations.conversation(id)).context(BG)).entries;
    const kept = entries.findLast((entry) => entry.kind === "raqs.user")!.data as { text: string; skipped?: boolean; question?: number };
    assert.deepEqual([kept.text, kept.skipped, kept.question], ["Skipped the question", true, 1], "the conversation keeps that the user skipped it");

    askOnly = true;
    const other = (await studio.conversations.create()).id;
    await studio.conversations.send(other, "Set up live trading for the strategy.");
    await until(async () => (await read(other)).question !== null && !(await studio.conversations.busy(other)), "the user-only question");
    assert.equal((await api(`/api/conversations/${other}/messages`, { skip: true, question_id: 1 })).status, 200);
    await until(async () => seen.length === 4 && !(await studio.conversations.busy(other)), "the second skip");
    assert.equal(seen[3], 'You asked "Which account should the strategy trade in?", which only the user can answer, and they skipped it. It stays theirs: leave what depends on it undone, and say so in your answer.');
    assert.equal((await read(other)).decided?.needsUser, true, "the page says it is still theirs");
  } finally {
    await gateway.close();
    await studio.close();
  }
});

test("a unit's question can be skipped from its card: the unit is told so, from the user, and its record keeps the skip (X1)", async () => {
  const heard: string[] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    const first = messages.find((message) => message.role === "user");
    const opening = typeof first?.content === "string" ? first.content : JSON.stringify(first?.content ?? "");
    if (opening.startsWith("Work: Rebalance check")) {
      if (last.role !== "user") return say("Waiting.");
      heard.push(text);
      return text.startsWith("Work:") ? call("ask_user", { question: "Rebalance monthly or weekly?", options: ["Monthly", "Weekly"], recommended: "Monthly", why: "Lower turnover", needs_user: true }) : say("Leaving the schedule open.");
    }
    if (last.role === "user" && text === "Check the rebalance") return call("work_start", { title: "Rebalance check", objective: "Check the rebalance frequency." });
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "unit-question-skip");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.update(id, { decisions: "approve" });
    await studio.conversations.send(id, "Check the rebalance");
    const parent = await studio.conversations.conversation(id);
    const record = async () => (await studio.harness.snapshot(WorkDoc, parent.id, BG))?.units.u1;
    await until(async () => (await record())?.status === "waiting_input", "the unit's question");
    const asked = (await studio.harness.snapshot(UnitInfoDoc, conversationId((await record())!.conversation)!, BG))!.question!;
    await studio.extensions.work.send(studio.harness, parent, "u1", "", false, BG, asked.id, true);
    await until(async () => heard.length === 2, "the skip to reach the unit");
    assert.equal(heard[1]!.split("\n\n")[0], 'You asked "Rebalance monthly or weekly?", which only the user can answer, and they skipped it. It stays theirs: leave what depends on it undone, and say so in your answer.');
    assert.match(heard[1]!, /\[Source: the user, addressing this work unit/, "it comes from the user, not the coordinator");
    const settled = (await studio.harness.snapshot(UnitInfoDoc, conversationId((await record())!.conversation)!, BG))!.question!;
    assert.deepEqual([settled.answered, settled.decided?.by, settled.decided?.choice, (settled.decided as { skipped?: boolean } | undefined)?.skipped], [true, "user", "Skipped", true]);
  } finally {
    await studio.close();
  }
});

test("a second parallel ask_user call cannot silently overwrite an unanswered question, and kind is preserved", async () => {
  const toolResults: string[] = [];
  const models = scriptedModels(({ last, text }) => {
    if (last.role === "toolResult") {
      toolResults.push(text);
      return say("Waiting on your choice.");
    }
    if (last.role === "user" && text.startsWith("Clarify")) {
      return {
        role: "assistant",
        content: [
          { type: "toolCall", id: "q-1", name: "ask_user", arguments: { kind: "clarify", question: "Which universe?", options: ["SSE 50", "CSI 300"], needs_user: true } },
          { type: "toolCall", id: "q-2", name: "ask_user", arguments: { kind: "clarify", question: "Which cadence?", options: ["Monthly", "Weekly"], needs_user: true } },
        ],
        api: "openai-responses",
        provider: "faux",
        model: "faux-1",
        usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "toolUse",
        timestamp: Date.now(),
      };
    }
    return say("Done.");
  });
  const studio = await openStudio(fixture, models, "conversation-question-no-clobber");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Clarify my preferences");
    const conv = await studio.conversations.conversation(id);
    await until(async () => Boolean((await studio.harness.snapshot(UnitInfoDoc, conv.id, BG))?.question), "first question saved");
    const q = (await studio.harness.snapshot(UnitInfoDoc, conv.id, BG))!.question!;
    assert.equal(q.text, "Which universe?", "first pending question must stay intact");
    assert.equal(q.kind, "clarify", "explicit kind is persisted on Question");
    assert.equal(q.id, 1);
  } finally {
    await studio.close();
  }
});
