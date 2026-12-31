// The HTTP gateway: session token and host checks, conversations with page context, live events, unit
// controls and engine capabilities through the same door the web client uses.

import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { type Gateway, startGateway, STUDIO_HTML_CSP } from "../src/http/server.ts";
import type { Studio } from "../src/studio.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
let studio: Studio;
let gateway: Gateway;
let base: string;
const revisionSteps = [{ id: "source", title: "Source", depends_on: [] }, { id: "costs", title: "Costs", depends_on: ["source"] }, { id: "reconcile", title: "Reconcile", depends_on: ["costs"] }, { id: "independent", title: "Independent", depends_on: [] }];

before(async () => {
  fixture = await startEngine();
  const models = scriptedModels(({ messages, last, text }) => {
    const unit = JSON.stringify(messages).includes("You complete one piece of work handed to you");
    if (unit && last.role === "user" && text.includes("Answer to your question")) return say(`Received the answer: ${text}`);
    if (unit) return last.role === "user" ? call("ask_user", { question: "Which market?" }) : say("waiting");
    if (last.role === "user" && text === "Set the cost plan") return call("plan_set", { goal: "Review costs", steps: revisionSteps });
    if (last.role === "user" && text === "Revise without a reason") return call("plan_set", { plan: "p1", goal: "Review costs", steps: revisionSteps, why: " " });
    if (last.role === "user" && text === "Clarify the purpose") return call("plan_set", { plan: "p1", goal: "Review costs and audit charges", steps: revisionSteps, why: "  Include the requested audit.  " });
    if (last.role === "user" && text === "Cancel only the independent step") return call("plan_control", { plan: "p1", action: "cancel", step: "independent" });
    if (last.role === "user" && text === "Adopt the source") return call("write", { path: "approved-archive.md", content: "Approved archive\n" });
    if (last.role === "toolResult" && last.toolName === "write" && text.includes("approved-archive.md")) {
      return call("plan_deliver", { plan: "p1", step: "source", status: "delivered", summary: "Approved archive", evidence: ["file:approved-archive.md"] });
    }
    if (last.role === "user" && text === "Ask root plan question") return call("ask_user", { question: "Approve the cost review?", plan: "p1", options: ["Run on Auto", "Stop"], recommended: "Run on Auto", why: "Ready" });
    if (last.role === "user" && text === "Ask root step question") return call("ask_user", { question: "Approve the cost step?", plan: "p1", step: "costs" });
    if (last.role === "user" && text.includes('Answer to your question "Approve the cost review?"')) return say(`Root approved: ${text}`);
    if (last.role === "user" && text.includes("Please explain the fee")) return say(`Coordinator received: ${text}`);
    if (last.role === "user" && text.includes("[Viewing:")) return say(`I see you are on ${/\[Viewing: ([^\]]+)\]/.exec(text)![1]}`);
    if (last.role === "user" && text.includes("start a reader")) return call("work_start", { title: "Reader", objective: "Read." });
    if (last.role === "user" && text.includes("open data")) return call("ui_open", { page: "data", reason: "Datasets" });
    if (last.role === "user" && text.includes("Note the plan")) return call("write", { path: "notes/plan.md", content: "# Plan\n\nMomentum first.\n" });
    if (last.role === "user" && text.includes("Sketch an idea")) return call("write", { path: "notes/idea.md", content: "# Idea\n" });
    if (last.role === "toolResult" && last.toolName === "write" && text.includes("idea.md")) return say("Sketched.");
    if (last.role === "toolResult" && last.toolName === "write") return call("output_submit", { title: "The plan", file: "notes/plan.md" });
    if (last.role === "toolResult" && last.toolName === "output_submit") return say("The plan is in **notes/plan.md**.");
    return say("ok");
  });
  // A real provider without credentials: its models exist but are not signed in.
  models.setProvider(openaiProvider());
  studio = await openStudio(fixture, models, "gateway");
  gateway = await startGateway(studio, { port: 0 });
  base = `http://127.0.0.1:${gateway.port}`;
});

after(async () => {
  await gateway.close();
  await studio.close();
  await fixture.close();
});

async function api<T = any>(method: string, path: string, body?: unknown, token = gateway.token): Promise<{ status: number; body: T }> {
  const response = await fetch(base + path, {
    method,
    headers: { "content-type": "application/json", "x-raqs-token": token },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const raw = await response.text();
  try {
    return { status: response.status, body: JSON.parse(raw) as T };
  } catch (error) {
    throw new Error(`${method} ${path} -> ${response.status} (${ JSON.stringify(raw) }): ${String(error)}`);
  }
}

test("missing client files during an update do not crash the gateway or its API", async () => {
  const webRoot = join(fixture.root, "web-update");
  await mkdir(webRoot);
  await writeFile(join(webRoot, "index.html"), "<main>Before update</main>");
  const web = await startGateway(studio, { port: 0, webRoot });
  const url = `http://127.0.0.1:${web.port}`;
  try {
    const htmlRes = await fetch(`${url}/studies/example`);
    assert.equal(htmlRes.headers.get("content-security-policy"), STUDIO_HTML_CSP);
    assert.equal(htmlRes.headers.get("referrer-policy"), "no-referrer");
    assert.equal(htmlRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(await htmlRes.text(), "<main>Before update</main>");

    // OAuth callback HTML must carry the same strict local-only CSP & security headers (C4BV6-01).
    const oauthRes = await fetch(`${url}/api/connectors/oauth/callback`);
    assert.equal(oauthRes.headers.get("content-security-policy"), STUDIO_HTML_CSP);
    assert.equal(oauthRes.headers.get("referrer-policy"), "no-referrer");
    assert.equal(oauthRes.headers.get("x-content-type-options"), "nosniff");

    await rm(join(webRoot, "index.html"));
    assert.equal((await fetch(`${url}/studies/example`)).status, 503);
    assert.equal((await fetch(`${url}/api/conversations`)).status, 200);
    assert.equal((await fetch(`${url}/assets/absent.js`)).status, 404);
    await writeFile(join(webRoot, "index.html"), "<main>After update</main>");
    assert.equal(await (await fetch(`${url}/studies/example`)).text(), "<main>After update</main>");
  } finally { await web.close(); }
});

test("state changes need the session token and only loopback host names are served", async () => {
  const session = await fetch(`${base}/api/session`).then((response) => response.json());
  assert.equal(session.token, gateway.token);
  assert.ok(session.pages.study.params.some((param: { name: string }) => param.name === "run"));
  assert.deepEqual(session.providers.map((provider: { id: string }) => provider.id), ["openai", "anthropic", "openrouter", "codex"]);
  assert.equal((await api("POST", "/api/conversations", {}, "wrong")).status, 403);
  const status = await new Promise<number>((resolve, reject) => {
    const call = httpRequest({ host: "127.0.0.1", port: gateway.port, path: "/api/session", headers: { host: "evil.example" } }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    call.on("error", reject);
    call.end();
  });
  assert.equal(status, 421);
});

test("a message carries the page the user is on and live events stream the answer", async () => {
  const { body: conversation } = await api("POST", "/api/conversations", { title: "Pages" });
  const events: any[] = [];
  const controller = new AbortController();
  const stream = fetch(`${base}/api/conversations/${conversation.id}/events`, { signal: controller.signal }).then(async (response) => {
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      for (let index = buffer.indexOf("\n\n"); index >= 0; index = buffer.indexOf("\n\n")) {
        const frame = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (frame.startsWith("data: ")) events.push(...JSON.parse(frame.slice(6)));
      }
    }
  }).catch(() => undefined);
  await api("POST", `/api/conversations/${conversation.id}/messages`, {
    text: "what is this?",
    view: { page: "study", params: { id: "study-0123", run: "run-0456" } },
  });
  for (let tries = 0; tries < 200 && !events.some((event) => event.type === "message_end" && event.entry?.kind === "pi.assistant"); tries++) await delay(25);
  controller.abort();
  await stream;
  assert.equal(events[0].type, "snapshot");
  const answer = events.find((event) => event.type === "message_end" && event.entry?.kind === "pi.assistant");
  assert.match(JSON.stringify(answer.entry), /Research report \(study: id=study-0123, run=run-0456\)/);
  const bad = await api("POST", `/api/conversations/${conversation.id}/messages`, { text: "x", view: { page: "nowhere" } });
  assert.equal(bad.status, 400);
  assert.match(bad.body.message, /Unknown page nowhere/);

  // Behind a proxy that holds streams back, the page asks for the snapshot: it comes when it changed, else nothing.
  const first = await fetch(`${base}/api/conversations/${conversation.id}/events?poll=`);
  assert.equal(first.status, 200);
  const polled = (await first.json()) as { tag: string; events: any[] };
  assert.equal(polled.events[0].type, "snapshot");
  assert.ok(polled.events[0].entries.some((entry: any) => entry.kind === "pi.assistant"));
  assert.equal((await fetch(`${base}/api/conversations/${conversation.id}/events?poll=${polled.tag}`)).status, 204);
  await api("POST", `/api/conversations/${conversation.id}/messages`, { text: "and now?" });
  let changed = 204;
  for (let tries = 0; tries < 200 && changed === 204; tries++) {
    changed = (await fetch(`${base}/api/conversations/${conversation.id}/events?poll=${polled.tag}`)).status;
    if (changed === 204) await delay(25);
  }
  assert.equal(changed, 200);
});

test("the agent opens pages through registered targets", async () => {
  const { body: conversation } = await api("POST", "/api/conversations", {});
  await api("POST", `/api/conversations/${conversation.id}/messages`, { text: "open data please" });
  const handle = await studio.conversations.conversation(conversation.id);
  await handle.waitForIdle(BG);
  const { messages } = await handle.context(BG);
  const result = messages.find((message) => message.role === "toolResult" && message.toolName === "ui_open");
  assert.ok(result && result.role === "toolResult" && !result.isError);
  // The model sees the confirmation text; the client applies the directive from the result details.
  assert.match(JSON.stringify(result.content), /Prepared the Data page link/);
  assert.deepEqual((result as any).details.directive, { kind: "open", target: { page: "data", params: {} }, reason: "Datasets" });
});

test("unit questions are answered from the product without asking a model", async () => {
  const { body: conversation } = await api("POST", "/api/conversations", {});
  await api("POST", `/api/conversations/${conversation.id}/messages`, { text: "start a reader" });
  let units: any[] = [];
  for (let tries = 0; tries < 400; tries++) {
    units = (await api("GET", `/api/conversations/${conversation.id}/work`)).body.units;
    if (units[0]?.status === "waiting_input") break;
    await delay(25);
  }
  assert.equal(units[0].status, "waiting_input");
  assert.equal(units[0].question.text, "Which market?");
  assert.deepEqual(units[0].startedBy, { id: "research-assistant", name: "Research Assistant" }, "a general work unit is the work of the agent that started it");
  assert.deepEqual(units[0].children, [], "what it handed on in turn: nothing yet");
  const route = `/api/conversations/${conversation.id}/work/${units[0].name}/send`;
  assert.equal((await api("POST", route, { text: "A-shares" })).status, 400, "free text cannot bypass the coordinator");
  assert.equal((await api("POST", route, { text: "A-shares", question_id: units[0].question.id + 1 })).status, 400);
  const sent = await api("POST", route, { skip: true, question_id: units[0].question.id });
  assert.equal(sent.status, 200);
  const stopped = await api("POST", `/api/conversations/${conversation.id}/work/${units[0].name}/stop`, { mode: "cancel" });
  assert.equal(stopped.status, 200);
  const after = (await api("GET", `/api/conversations/${conversation.id}/work`)).body.units[0];
  assert.equal(after.status, "stopped");
  assert.equal(after.question, null);
});

test("a Task reference answers the open question once and sends follow-up to the coordinator", async () => {
  const { body: conversation } = await api("POST", "/api/conversations", {});
  const route = `/api/conversations/${conversation.id}`;
  const parent = await studio.conversations.conversation(conversation.id);
  await api("POST", `${route}/messages`, { text: "start a reader" });
  let unit: any;
  for (let tries = 0; tries < 400; tries++) {
    unit = (await api("GET", `${route}/work`)).body.units[0];
    if (unit?.status === "waiting_input") break;
    await delay(25);
  }
  assert.equal(unit?.status, "waiting_input");
  const reference = { task: unit.plan, step: unit.step, path: [] };
  const foreign = { ...reference, path: ["u999"] };
  assert.equal((await api("POST", `${route}/messages`, { text: "Wrong scope", reference: foreign })).status, 400);
  const message = { text: "A-shares at auction", question_id: unit.question.id, reference, requestId: "step-answer" };
  const [first, retry] = await Promise.all([api("POST", `${route}/messages`, message), api("POST", `${route}/messages`, message)]);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.deepEqual(first.body, retry.body);
  await studio.harness.waitForIdle(BG);
  const entries = (await parent.context(BG)).entries;
  assert.equal(entries.filter(entry => entry.kind === "raqs.task-answer").length, 1);
  assert.ok(entries.some(entry => entry.kind === "raqs.task-answer" && JSON.stringify(entry.data).includes(message.text)));
  assert.ok(!entries.some(entry => entry.kind === "raqs.user" && JSON.stringify(entry.data).includes(message.text)), "no coordinator input submitted for Lane 1");
  let work: any;
  for (let tries = 0; tries < 400; tries++) {
    work = (await api("GET", `${route}/work`)).body.units[0];
    if (work?.status === "done") break;
    await delay(25);
  }
  assert.equal(work?.status, "done");
  assert.match(work.summary, /Received the answer.*A-shares at auction/);
  assert.equal((await api("POST", `${route}/messages`, { ...message, requestId: "stale-answer" })).status, 400);
  assert.equal((await api("POST", `${route}/messages`, { text: "Please explain the fee", reference })).status, 200);
  await parent.waitForIdle(BG);
  const messages = (await parent.context(BG)).messages;
  assert.ok(messages.some(message => message.role === "assistant" && message.content.some(block => block.type === "text" &&
    block.text.includes(`Coordinator received: Please explain the fee\n\n[Task step reference: ${unit.plan} / ${unit.step}.`))));
});

test("root step approval matches the exact step and records one deterministic answer", async () => {
  const { body: conversation } = await api("POST", "/api/conversations", {});
  const route = `/api/conversations/${conversation.id}`;
  const parent = await studio.conversations.conversation(conversation.id);
  assert.equal((await api("PATCH", route, { decisions: "approve" })).status, 200);
  for (const text of ["Set the cost plan", "Ask root step question"]) {
    assert.equal((await api("POST", `${route}/messages`, { text })).status, 200);
    await parent.waitForIdle(BG);
  }
  const read = async () => (await api("GET", `${route}/work`)).body;
  const open = (await read()).question;
  assert.equal(open?.planStep, "costs");
  const reference = { task: "p1", step: "independent", path: [] };
  const answer = { text: "Go ahead", reference, question_id: open.id, requestId: "wrong-step" };
  assert.equal((await api("POST", `${route}/messages`, answer)).status, 400);
  assert.equal((await api("POST", `${route}/messages`, { text: "Please explain the fee", reference })).status, 200);
  await parent.waitForIdle(BG);
  assert.equal((await read()).question?.id, open.id);

  const exact = { ...answer, reference: { ...reference, step: "costs" }, requestId: "right-step" };
  const [first, retry] = await Promise.all([api("POST", `${route}/messages`, exact), api("POST", `${route}/messages`, exact)]);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual(retry, first);
  await parent.waitForIdle(BG);
  const after = await read();
  assert.equal(after.question, null);
  assert.deepEqual(after.plans.find((plan: { id: string }) => plan.id === "p1")?.stepApprovals, { costs: 1 });
  const entries = (await parent.context(BG)).entries;
  assert.equal(entries.filter(entry => entry.kind === "raqs.task-answer").length, 1);
  assert.ok(!entries.some(entry => entry.kind === "raqs.user" && JSON.stringify(entry.data).includes(exact.text)));
});

test("Task history reads normal revision reasons and the step control fences required descendants", async () => {
  const { body: conversation } = await api("POST", "/api/conversations", {});
  const route = `/api/conversations/${conversation.id}`;
  const parent = await studio.conversations.conversation(conversation.id);
  const send = async (text: string) => {
    assert.equal((await api("POST", `${route}/messages`, { text })).status, 200);
    await studio.harness.waitForIdle(BG);
  };
  const read = async () => (await api("GET", `${route}/tasks`)).body.tasks[0];
  await send("Set the cost plan");
  assert.equal((await read()).revision, 1);
  await send("Revise without a reason");
  assert.equal((await read()).revision, 1);
  assert.ok((await parent.context(BG)).messages.some(message => message.role === "toolResult" && message.isError && JSON.stringify(message.content).includes("revision needs why")));
  await send("Clarify the purpose");
  const revised = await read();
  assert.equal(revised.revision, 2);
  assert.equal(revised.revisions[0].why, "Include the requested audit.");
  assert.match(revised.revisions[0].request, new RegExp(`^${conversation.id}/`));
  await send("Adopt the source");
  assert.equal((await read()).steps[0].status, "delivered");

  for (const step of ["costs", "independent"]) {
    await studio.extensions.work.start(studio.harness, parent, step, { plan: "p1", step, title: step, objective: "Ask which market." }, BG);
  }
  let before: any[] = [];
  for (let tries = 0; tries < 400; tries++) {
    before = (await api("GET", `${route}/work`)).body.units;
    if (before.length === 2 && before.every(unit => unit.status === "waiting_input")) break;
    await delay(25);
  }
  assert.deepEqual(before.map(unit => unit.status), ["waiting_input", "waiting_input"]);
  const stopped = await api("POST", `${route}/plans/p1`, { action: "cancel", step: "costs" });
  assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
  await studio.harness.waitForIdle(BG);
  const after = (await api("GET", `${route}/work`)).body.units;
  assert.equal(after.find((unit: any) => unit.step === "costs").status, "discarded");
  assert.equal(after.find((unit: any) => unit.step === "independent").status, "waiting_input");
  assert.deepEqual((await read()).steps.map((step: any) => [step.id, step.status]), [
    ["source", "delivered"], ["costs", "blocked"], ["reconcile", "blocked"], ["independent", "running"],
  ]);
  assert.equal((await api("POST", `${route}/plans/p1`, { action: "cancel", step: "costs" })).status, 200);
  const late = before.find((unit: any) => unit.step === "costs");
  assert.equal((await api("POST", `${route}/work/${late.name}/send`, { question_id: late.question.id, text: "Too late" })).status, 400);
  const control = (await parent.context(BG)).entries.filter(entry => entry.kind === "raqs.plan-control");
  assert.equal(control.length, 1);
  assert.deepEqual((control[0]!.data as { affected: string[] }).affected, ["costs", "reconcile"]);
  await send("Cancel only the independent step");
  assert.equal((await read()).steps.find((step: any) => step.id === "independent").status, "blocked");
  const overview = await api("GET", `/api/tasks/overview?conversation=${conversation.id}`);
  assert.equal(overview.status, 200);
  assert.equal(overview.body.tasks.length, 1);
  assert.ok(["conversation", "conversationTitle", "archived", "updated", "task", "plan", "task_status", "worked_ms", "units", "faces"].every((key) => key in overview.body.tasks[0]));
  assert.equal(overview.body.tasks[0].task_status, "blocked");
  assert.equal(typeof overview.body.tasks[0].worked_ms, "number");

  await api("PATCH", route, { decisions: "plan" });
  await send("Ask root plan question");
  const rootQuestion = (await api("GET", `${route}/work`)).body.question;
  assert.equal(rootQuestion?.text, "Approve the cost review?");
  // Explicit question_id is required to settle a root plan question (MCA-RB2-03).
  const rootAnswered = await api("POST", `${route}/messages`, {
    text: "Run on Auto",
    reference: { task: "p1", step: "source", path: [] },
    question_id: rootQuestion.id,
    requestId: "root-ref-answer",
  });
  assert.equal(rootAnswered.status, 200);
  await parent.waitForIdle(BG);
  assert.equal((await api("GET", `${route}/work`)).body.question, null);
  const entries = (await parent.context(BG)).entries;
  assert.ok(entries.some(entry => entry.kind === "raqs.task-answer" && JSON.stringify(entry.data).includes("Run on Auto")));
  assert.ok(!entries.some(entry => entry.kind === "raqs.user" && JSON.stringify(entry.data).includes("Run on Auto")));

  await api("PATCH", route, { archived: true });
  const archivedScoped = await api("GET", `/api/tasks/overview?conversation=${conversation.id}`);
  assert.equal(archivedScoped.body.tasks.length, 1);
  assert.equal(archivedScoped.body.tasks[0].archived, true);
  await api("PATCH", route, { archived: false });
});

test("a project's work, the agents' activity and what learning did read the records work already keeps", async () => {
  const project = (await api("POST", "/api/projects", { name: "Work views" })).body;
  const { body: conversation } = await api("POST", "/api/conversations", { project: project.id });
  await api("POST", `/api/conversations/${conversation.id}/messages`, { text: "start a reader" });
  let rows: any[] = [];
  for (let tries = 0; tries < 400; tries++) {
    rows = (await api("GET", `/api/projects/${project.id}/work`)).body.work;
    if (rows[0]?.state === "needs_you") break;
    await delay(25);
  }
  assert.equal(rows.length, 1, "one row: the conversation's work unit on no plan");
  assert.equal(rows[0].state, "needs_you", "the unit asked a question, so its work waits for the user");
  assert.equal(rows[0].conversation, conversation.id);
  assert.equal(rows[0].faces.length, 1);
  // Downloads under way, from anywhere, for the data pages (§229): none while nothing downloads.
  assert.deepEqual((await api("GET", "/api/data/operations")).body, { operations: [] });
  const activity = (await api("GET", "/api/agents/activity")).body;
  assert.equal(activity.days.length, 14);
  const assistant = activity.nodes["research-assistant"];
  assert.ok(assistant.requests >= 1 && assistant.working >= 1, `handed work with nothing back yet: in it now (${JSON.stringify(activity.nodes)})`);
  const learning = (await api("GET", "/api/learning/overview")).body;
  assert.deepEqual(Object.keys(learning.funnel), ["observed", "worth", "proposed", "offered", "adopted", "effective", "concerns", "rolledBack"]);
  assert.deepEqual(learning.parts.map((item: { part: string }) => item.part), ["agent", "skill", "routing", "structure", "preference"]);
  assert.deepEqual(learning.platform, []);
  const units = (await api("GET", `/api/conversations/${conversation.id}/work`)).body.units;
  await api("POST", `/api/conversations/${conversation.id}/work/${units[0].name}/stop`, { mode: "cancel" });
});

test("page actions call the same engine capabilities and settings persist", async () => {
  const prepared = await api("POST", "/api/call/data.prepare_example", { arguments: {} });
  assert.equal(prepared.status, 200);
  assert.match(prepared.body.result.id, /^data-/);
  const refused = await api("POST", "/api/call/data.describe", { arguments: { dataset: "data-missing" } });
  assert.equal(refused.status, 422);
  // Malformed engine requests name the field, so an agent can correct its arguments.
  await assert.rejects(studio.engine.finish("study-missing", "summary", [null as unknown as string], []), {
    code: "invalid_request",
    detail: "evidence_refs.0: Input should be a valid string",
  });
  const model = await api("PUT", "/api/settings/model", { provider: "openai", modelId: "gpt-5-pro", thinking: "high" });
  assert.deepEqual(model.body.model, { provider: "openai", modelId: "gpt-5-pro", thinking: "high" });
  assert.equal((await api("PUT", "/api/settings/model", { provider: "x", modelId: "y", thinking: "high" })).status, 400);
  assert.equal((await api("PUT", "/api/settings/model", { provider: "openai", modelId: "gpt-5-pro", thinking: "loud" })).status, 400);
  // Document work follows the main provider's gpt-5-nano at high effort until set on its own; each role keeps its own choice.
  assert.deepEqual((await api("GET", "/api/auth")).body.documents, { provider: "openai", modelId: "gpt-5-nano", thinking: "high" });
  const documents = await api("PUT", "/api/settings/model", { role: "documents", provider: "faux", modelId: "faux-1", thinking: "low" });
  assert.equal(documents.body.role, "documents");
  const auth = (await api("GET", "/api/auth")).body;
  assert.deepEqual([auth.model.modelId, auth.documents.modelId], ["gpt-5-pro", "faux-1"]);
  assert.equal((await api("PUT", "/api/settings/model", { role: "everything", provider: "faux", modelId: "faux-1", thinking: "low" })).status, 400);
  await api("PUT", "/api/settings/model", { provider: "faux", modelId: "faux-1", thinking: "off" });
});

test("a conversation without a signed-in model is refused before anything is written", async () => {
  const before = (await api("GET", "/api/conversations")).body.conversations.length;
  await api("PUT", "/api/settings/model", { provider: "openai", modelId: "gpt-5-pro", thinking: "high" });
  try {
    const refused = await api("POST", "/api/conversations", {});
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, "sign_in");
    assert.equal(refused.body.provider, "openai");
    assert.equal((await api("GET", "/api/conversations")).body.conversations.length, before);
  } finally {
    await api("PUT", "/api/settings/model", { provider: "faux", modelId: "faux-1", thinking: "off" });
  }
});

test("a conversation moves to another model, and usage and live tasks are visible", async () => {
  const { body: conversation } = await api("POST", "/api/conversations", { title: "models" });
  const moved = await api("PUT", `/api/conversations/${conversation.id}/model`, { provider: "faux", modelId: "faux-1", thinking: "low" });
  assert.equal(moved.status, 200);
  assert.deepEqual(moved.body.model, { provider: "faux", modelId: "faux-1", thinking: "low" });
  const agent = await (await studio.conversations.conversation(conversation.id)).agent(BG);
  assert.equal(agent.thinkingLevel, "low");
  assert.equal((await api("PUT", `/api/conversations/${conversation.id}/model`, { provider: "nowhere", modelId: "x" })).status, 400);
  assert.equal((await api("PUT", `/api/conversations/${conversation.id}/model`, { provider: "faux", modelId: "faux-1", thinking: "loud" })).status, 400);
  await api("POST", `/api/conversations/${conversation.id}/messages`, { text: "hi" });
  await studio.harness.waitForIdle(BG);
  const usage = await api("GET", `/api/conversations/${conversation.id}/usage`);
  assert.ok(Object.keys(usage.body.conversation.models).includes("faux/faux-1"));
  assert.equal(typeof usage.body.total.totalTokens, "number");
  const tasks = await api("GET", "/api/tasks");
  assert.equal(tasks.status, 200);
  assert.equal(typeof tasks.body.tasks, "object");
});

test("an agent's document is read-only to the user; a copy in the Library is theirs to edit", async () => {
  const { WorkspaceFiles } = await import("../src/workspace/files.ts");
  const { outputIdOf } = await import("../src/agent/outputs.ts");
  const path = "conversations/77/notes/plan.md";
  const sha = studio.files.store("# Momentum plan\n\nTest 12-1 momentum after costs.\n");
  studio.files.put(path, sha);
  await studio.harness.commit((tx) => WorkspaceFiles.record(tx, path, { sha, before: null, at: Date.now(), by: "agent", conversation: "77" }), BG);
  const refused = await api("POST", "/api/files/save", { path, text: "Changed" });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "agent_document");
  assert.equal((await api("POST", "/api/files/restore", { path, sha: null })).status, 409, "nor restored by the user");
  assert.equal(studio.files.read(path), "# Momentum plan\n\nTest 12-1 momentum after costs.\n", "the agent's document is as it wrote it");

  const workPath = ".raqs-work/77/work-note.md";
  await mkdir(join(studio.files.root, ".raqs-work", "77"), { recursive: true });
  await writeFile(join(studio.files.root, workPath), studio.files.read(path)!);
  const workFile = await api("GET", `/api/files/content?path=${encodeURIComponent(workPath)}`);
  assert.equal(workFile.status, 200);
  assert.equal(workFile.body.text, studio.files.read(path));
  assert.deepEqual(workFile.body.versions, []);
  const saveWork = await api("POST", "/api/files/save", { path: workPath, text: "Changed" });
  const restoreWork = await api("POST", "/api/files/restore", { path: workPath, sha: null });
  assert.deepEqual([saveWork.status, saveWork.body.code], [409, "agent_document"]);
  assert.deepEqual([restoreWork.status, restoreWork.body.code], [409, "agent_document"]);
  assert.equal(studio.files.read(workPath), workFile.body.text);

  // The file is attached to the reply that wrote it; the copy names that output.
  await studio.engine.syncOutputs("77", null, [{ key: "reply:3", title: "Write the plan", summary: "Wrote the plan.", body: null, body_digest: null, attachments: [`file:${path}`], source: {}, evidence: [], at: 1 }]);
  const copied = await api<{ path: string }>("POST", "/api/files/library", { path });
  assert.equal(copied.status, 200);
  assert.match(copied.body.path, /^library\/Momentum plan\.md$/);
  assert.match(studio.files.read(copied.body.path)!, /^# Momentum plan\n\n> Copied from the document “Momentum plan” on .+\n\nTest 12-1 momentum after costs\.\n$/);
  const content = await api<{ versions: { by: string; from?: string }[] }>("GET", `/api/files/content?path=${encodeURIComponent(copied.body.path)}`);
  assert.deepEqual([content.body.versions.at(-1)!.by, content.body.versions.at(-1)!.from], ["user", outputIdOf("77", "reply:3")], "the copy is the user's and names what it came from");
  assert.equal((await api("POST", "/api/files/save", { path: copied.body.path, text: "# Momentum plan\n\nMine now.\n" })).status, 200);
  assert.equal(studio.files.read(copied.body.path), "# Momentum plan\n\nMine now.\n");
  const mine = await api<{ files: { path: string; by: string }[] }>("GET", "/api/files?by=user");
  assert.ok(mine.body.files.some((file) => file.path === copied.body.path), "it is listed among the user's notes");

  // Any output goes to the Library the same way: its body as it is now.
  const body = "outputs/78/reading.md";
  studio.files.put(body, studio.files.store("Three reports agree on medium-term momentum, after costs."));
  await studio.engine.syncOutputs("78", null, [{ key: "reply:1", title: "A reading", summary: "Three reports agree.", body, body_digest: "d1", attachments: [], source: {}, evidence: [], at: 1 }]);
  const fromOutput = await api<{ path: string }>("POST", `/api/outputs/${outputIdOf("78", "reply:1")}/library`);
  assert.equal(fromOutput.status, 200);
  assert.match(studio.files.read(fromOutput.body.path)!, /Copied from the artifact “A reading”[\s\S]*Three reports agree on medium-term momentum, after costs\./);
});

test("a conversation's outputs come with their text and the message that delivered them; any output is pinned and opened", async () => {
  const created = await api<{ id: string }>("POST", "/api/conversations", {});
  await api("POST", `/api/conversations/${created.body.id}/messages`, { text: "Note the plan", requestId: "gateway-outputs" });
  await studio.harness.waitForIdle(BG);
  const listed = await api<{ outputs: { id: string; text: string; summary: string; locate: number | null; agent: string; attachments: { ref: string }[]; source: { entry?: number } }[] }>("GET", `/api/conversations/${created.body.id}/outputs`);
  assert.equal(listed.status, 200);
  const [output] = listed.body.outputs;
  assert.equal(listed.body.outputs.length, 1, "the note the agent submitted is the output");
  assert.equal(output!.text, "# Plan\n\nMomentum first.\n", "the card reads the main file, the agent's own note");
  assert.equal(output!.summary, "Plan Momentum first.", "a summary is plain words");
  assert.equal((output as unknown as { format: string }).format, "markdown", "its main file's type");
  assert.equal(output!.agent, "Research Assistant");
  assert.equal(output!.locate, (output!.source as { submitted?: number }).submitted, "Locate opens the reply that submitted it");
  assert.deepEqual(output!.attachments.map((item) => item.ref), []);

  assert.deepEqual((await api("POST", `/api/outputs/${output!.id}/pin`, { pinned: true })).body, { id: output!.id, pinned: true });
  assert.equal((await api("POST", `/api/outputs/${output!.id}/pin`, {})).status, 400, "a pin says which way");
  const pinned = await api<{ outputs: { id: string; from: { title: string } }[] }>("GET", "/api/outputs?pinned=true");
  assert.deepEqual(pinned.body.outputs.map((item) => item.id), [output!.id]);
  const page = await api<{ text: string; body_versions: { tool?: string; sha: string }[]; process: unknown; locate: number }>("GET", `/api/outputs/${output!.id}`);
  assert.deepEqual([page.body.text, page.body.body_versions.map((version) => version.tool), page.body.process, page.body.locate], [output!.text, ["write"], null, output!.locate], "its versions are the file's");
  assert.equal((await api<{ text: string }>("GET", `/api/outputs/${output!.id}/versions/${page.body.body_versions[0]!.sha}`)).body.text, output!.text, "a version of its body reads back");
  assert.equal((await api("GET", `/api/outputs/${output!.id}/versions/${"0".repeat(64)}`)).status, 404, "nothing else is served through it");

  // A file its agent wrote and did not submit is listed for the Files panel as not submitted (§58.5).
  await api("POST", `/api/conversations/${created.body.id}/messages`, { text: "Sketch an idea", requestId: "gateway-idea" });
  await studio.harness.waitForIdle(BG);
  const files = await api<{ files: { path: string; format: string; submitted: boolean }[] }>("GET", `/api/conversations/${created.body.id}/files`);
  assert.deepEqual(files.body.files.map((item) => [item.path, item.format, item.submitted]), [
    [`conversations/${created.body.id}/notes/idea.md`, "markdown", false],
    [`conversations/${created.body.id}/notes/plan.md`, "markdown", true],
  ]);
});

test("CX-RA-22-REPLY: whole-task and ordinary step comments never wake waiting_input units; explicit question_id wakes only the targeted unit and rejects duplicates", async () => {
  const { body: conversation } = await api("POST", "/api/conversations", {});
  const route = `/api/conversations/${conversation.id}`;
  const parent = await studio.conversations.conversation(conversation.id);
  // Create plan p1, deliver prerequisite "source", then start waiting units on "costs" and "independent".
  assert.equal((await api("POST", `${route}/messages`, { text: "Set the cost plan" })).status, 200);
  await studio.harness.waitForIdle(BG);
  assert.equal((await api("POST", `${route}/messages`, { text: "Adopt the source" })).status, 200);
  await studio.harness.waitForIdle(BG);
  await studio.extensions.work.start(studio.harness, parent, "reply-u-costs-1", { plan: "p1", step: "costs", title: "Fee check A", objective: "Ask which market." }, BG);
  await studio.extensions.work.start(studio.harness, parent, "reply-u-ind-1", { plan: "p1", step: "independent", title: "Market check B", objective: "Ask which market." }, BG);
  let waitingUnits: any[] = [];
  for (let tries = 0; tries < 400; tries++) {
    waitingUnits = (await api("GET", `${route}/work`)).body.units;
    if (waitingUnits.length === 2 && waitingUnits.every((u: any) => u.status === "waiting_input" && u.question)) break;
    await delay(25);
  }
  assert.equal(waitingUnits.length, 2);
  const uCosts = waitingUnits.find((u: any) => u.step === "costs");
  const uInd = waitingUnits.find((u: any) => u.step === "independent");

  // 1. Whole-task message (NO reference, NO question_id) must leave BOTH waiting units untouched.
  assert.equal((await api("POST", `${route}/messages`, { text: "Background note: use Simplified Chinese.", requestId: "whole-task-1" })).status, 200);
  await studio.harness.waitForIdle(BG);
  const afterWhole = (await api("GET", `${route}/work`)).body.units;
  assert.equal(afterWhole.find((u: any) => u.name === uCosts.name)?.status, "waiting_input");
  assert.equal(afterWhole.find((u: any) => u.name === uInd.name)?.status, "waiting_input");

  // 2. Ordinary step comment with reference but NO question_id (simulating late-arriving question while drafting a step note) must ALSO leave BOTH waiting units untouched!
  assert.equal(
    (await api("POST", `${route}/messages`, { text: "Keep this step note separate from open questions.", reference: { task: "p1", step: "costs", path: [] }, requestId: "step-note-1" })).status,
    200,
  );
  await studio.harness.waitForIdle(BG);
  const afterStepNote = (await api("GET", `${route}/work`)).body.units;
  assert.equal(afterStepNote.find((u: any) => u.name === uCosts.name)?.status, "waiting_input");
  assert.equal(afterStepNote.find((u: any) => u.name === uInd.name)?.status, "waiting_input");

  // 3. Dedicated question card answer to uCosts wakes ONLY uCosts; uInd stays waiting_input!
  assert.equal(
    (await api("POST", `${route}/work/${uCosts.name}/send`, { text: "12 bps", question_id: uCosts.question.id })).status,
    200,
  );
  for (let tries = 0; tries < 400; tries++) {
    const cur = (await api("GET", `${route}/work`)).body.units;
    if (cur.find((u: any) => u.name === uCosts.name)?.status === "done") break;
    await delay(25);
  }
  const afterA = (await api("GET", `${route}/work`)).body.units;
  assert.equal(afterA.find((u: any) => u.name === uCosts.name)?.status, "done");
  assert.equal(afterA.find((u: any) => u.name === uInd.name)?.status, "waiting_input", "uInd must remain untouched");

  // 4. Duplicate answer to uCosts's already-answered question_id is rejected with 400!
  assert.equal(
    (await api("POST", `${route}/work/${uCosts.name}/send`, { text: "12 bps again", question_id: uCosts.question.id })).status,
    400,
  );

  // 5. Second unit on the SAME step "costs" (same-step multiple units + late-arriving new question):
  await studio.extensions.work.start(studio.harness, parent, "reply-u-costs-2", { plan: "p1", step: "costs", replaces: uCosts.name, title: "Fee check A2", objective: "Ask which market." }, BG);
  let uCosts2: any;
  for (let tries = 0; tries < 400; tries++) {
    const cur = (await api("GET", `${route}/work`)).body.units;
    uCosts2 = cur.find((u: any) => u.step === "costs" && u.name !== uCosts.name);
    if (uCosts2?.status === "waiting_input" && uCosts2?.question) break;
    await delay(25);
  }
  assert.equal(uCosts2?.status, "waiting_input");
  assert.equal(
    (await api("POST", `${route}/messages`, { text: "Second step comment without question_id", reference: { task: "p1", step: "costs", path: [] }, requestId: "step-note-2" })).status,
    200,
  );
  await studio.harness.waitForIdle(BG);
  assert.equal((await api("GET", `${route}/work`)).body.units.find((u: any) => u.name === uCosts2.name)?.status, "waiting_input");
  assert.equal((await api("POST", `${route}/work/${uCosts2.name}/send`, { text: "CN A-shares", question_id: uCosts2.question.id })).status, 200);

  // 6. MCA-RB2-03: an ordinary step comment WITHOUT question_id must NEVER settle an open root-level plan question
  // or be swallowed from the main conversation; explicit question_id settles it cleanly.
  const { UnitInfoDoc } = await import("../src/agent/work.ts");
  const { conversationId } = await import("../src/agent/documents.ts");
  const rootCid = conversationId(conversation.id)!;
  await studio.harness.commit(async (tx) => {
    const info = await tx.doc(UnitInfoDoc, rootCid);
    info.question = {
      id: 77,
      text: "Approve running step costs?",
      options: ["Yes", "No"],
      asked: Date.now(),
      answered: false,
      plan: "p1",
      planRevision: 1,
      planStep: "costs",
    };
  }, BG);
  const beforeEntries = (await parent.context(BG)).entries.length;
  assert.equal(
    (await api("POST", `${route}/messages`, {
      text: "Ordinary root step note without question_id",
      reference: { task: "p1", step: "costs", path: [] },
      requestId: "root-step-note-no-qid",
    })).status,
    200,
  );
  await studio.harness.waitForIdle(BG);
  const infoAfterNote = await studio.harness.snapshot(UnitInfoDoc, rootCid, BG);
  assert.equal(infoAfterNote?.question?.answered, false, "ordinary step comment without question_id MUST NOT settle root plan question");
  const afterEntries = (await parent.context(BG)).entries;
  assert.ok(afterEntries.length > beforeEntries, "ordinary step comment MUST reach the main conversation instead of being swallowed");
  assert.ok(
    afterEntries.some((e: any) => e.kind === "raqs.user" && JSON.stringify(e.data).includes("Ordinary root step note without question_id")),
    "main conversation transcript must contain the step note as raqs.user",
  );
  // Explicit question_id settles the open root plan question cleanly.
  assert.equal(
    (await api("POST", `${route}/messages`, {
      text: "Yes",
      reference: { task: "p1", step: "costs", path: [] },
      question_id: 77,
      requestId: "root-step-answer-explicit-qid",
    })).status,
    200,
  );
  await studio.harness.waitForIdle(BG);
  const infoAfterExplicit = await studio.harness.snapshot(UnitInfoDoc, rootCid, BG);
  assert.equal(infoAfterExplicit?.question?.answered, true, "explicit question_id MUST settle open root plan question");
});
