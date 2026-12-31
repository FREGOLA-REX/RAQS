// A fallback model when the model service fails (platform design §78): a busy service moves the conversation to the
// fallback after three failures and pi-durable's retry answers there; a usage limit moves it at once and the request is
// continued there; the user's next message goes back to the conversation's own model; a unit whose model runs out goes
// on, on the fallback, instead of failing; a refused prompt never switches.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { BindingDoc, conversationId } from "../src/agent/documents.ts";
import { UnitInfoDoc, WorkDoc } from "../src/agent/work.ts";
import { FallbackDoc } from "../src/models/fallback.ts";
import type { Studio } from "../src/studio.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

const BACKUP = { provider: "faux-backup", modelId: "backup-1", thinking: "high" as const };
const failure = (text: string) => fauxAssistantMessage([], { stopReason: "error", errorMessage: text });
const textOf = (messages: readonly Message[]) =>
  messages
    .filter((message) => message.role === "user")
    .map((message) => (typeof message.content === "string" ? message.content : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")))
    .join("\n");

test("an owned budget stop neither calls the provider nor moves the request to the fallback", async () => {
  let mainCalls = 0, fallbackCalls = 0;
  const models = withBackup(() => { mainCalls++; return say("Unused main."); }, () => { fallbackCalls++; return "Unused fallback."; });
  const studio = await openStudio(fixture, models, "budget-no-fallback");
  try {
    studio.settings.setModel(BACKUP, "fallback");
    const made = await studio.conversations.create("Budget stop", { autoTitle: false });
    const id = conversationId(made.id)!;
    studio.settings.setModelLimits({ request: { tokens: 0 } });
    await studio.conversations.send(made.id, "Confirm that you received this controlled input.");
    await studio.harness.waitForIdle(BG);
    assert.equal(mainCalls, 0);
    assert.equal(fallbackCalls, 0);
    assert.equal((await studio.harness.snapshot(FallbackDoc, id, BG))?.to, undefined);
    // Failed responses are absent from model context; the native run outcome is the user-facing failure authority.
    const state = await studio.conversations.state(made.id);
    assert.match(state.failed ?? state.stalled ?? "", /budget_exhausted/);
  } finally { await studio.close(); }
});

test("a recovered child outside study authority never dispatches or switches to fallback", async () => {
  let primary = 0, backup = 0;
  const models = withBackup(() => { primary++; return say("Unused primary."); }, () => { backup++; return "Unused backup."; });
  const studio = await openStudio(fixture, models, "scope-no-fallback", { resume: false });
  try {
    studio.settings.setModel(BACKUP, "fallback");
    const parent = await studio.harness.createConversation({ ownership: { kind: "ownerless" }, init: async (tx, id) => {
      Object.assign(await tx.doc(BindingDoc, id), { kind: "study", studyId: "scope-boundary-fixture" });
    } }, BG);
    const child = await studio.harness.createConversation({ ownership: { kind: "ownerless" }, agent: {
      model: { provider: "faux", modelId: "faux-1" }, thinkingLevel: "off", extensions: [studio.extensions.find("turn-guard")!, studio.extensions.find("model-fallback")!],
    }, init: async (tx, id) => {
      Object.assign(await tx.doc(UnitInfoDoc, id), { name: "u99", parent: String(parent.id) });
    } }, BG);
    await (await child.submit({ type: "input", content: "Continue this stored child.", requestId: "scope-check" }, BG)).wait(BG).catch(() => undefined);
    await studio.harness.waitForIdle(BG);
    assert.equal(primary, 0);
    assert.equal(backup, 0);
    assert.equal((await studio.harness.snapshot(FallbackDoc, child.id, BG))?.to, undefined);
  } finally { await studio.close(); }
});

/** The scripted models plus a second provider, the fallback, which answers what it is asked by `backup`. */
function withBackup(primary: Parameters<typeof scriptedModels>[0], backup: (messages: readonly Message[]) => string) {
  const models = scriptedModels(primary);
  const faux = fauxProvider({ provider: BACKUP.provider, models: [{ id: BACKUP.modelId }], tokensPerSecond: 0 });
  faux.setResponses(Array.from({ length: 200 }, () => (context: { messages: unknown[] }) => fauxAssistantMessage([fauxText(backup(context.messages as Message[]))])));
  models.setProvider(faux.provider);
  return models;
}

async function until(check: () => Promise<boolean>, what: string, ms = 90_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await delay(100);
  }
}

const answers = async (studio: Studio, id: string) =>
  ((await (await studio.conversations.conversation(id)).context(BG)).messages as Message[])
    .flatMap((message) => (message.role === "assistant" && message.stopReason !== "error" ? [message] : []))
    .map((message) => ({ model: `${message.provider}/${message.model}`, text: message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("") }));

test("a busy service moves the conversation to the fallback after three failures, and the retry answers there", async () => {
  const models = withBackup(({ last, text }) => (last.role === "user" && text.includes("busy test") ? failure("429 Too Many Requests: rate limit") : say("Primary answer.")), () => "Answered on the fallback.");
  const studio = await openStudio(fixture, models, "fallback-busy");
  try {
    studio.settings.setModel(BACKUP, "fallback");
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "busy test: what is momentum?");
    await until(async () => (await answers(studio, id)).some((answer) => answer.text === "Answered on the fallback."), "the fallback to answer");
    const state = (await studio.harness.snapshot(FallbackDoc, conversationId(id)!, BG))!;
    assert.equal(state.trouble, "busy");
    assert.equal(state.to?.modelId, BACKUP.modelId);
    const listed = (await studio.conversations.list()).find((item) => item.id === id)!;
    assert.equal(listed.model?.provider, BACKUP.provider, "the conversation shows the model it now runs on");
  } finally {
    await studio.close();
  }
});

test("a usage limit moves it at once, the request continues there, and the next message goes back to the first model", async () => {
  let limited = true;
  let sections = "";
  const models = withBackup(
    ({ last, text }) => (last.role === "user" && text.includes("limit test") && limited ? failure("insufficient_quota: You exceeded your current quota") : say("Primary answer again.")),
    (messages) => {
      sections = JSON.stringify(messages.filter((message) => message.role === "system"));
      return "Continued on the fallback.";
    },
  );
  const studio = await openStudio(fixture, models, "fallback-limit");
  try {
    studio.settings.setModel(BACKUP, "fallback");
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "limit test: summarize the report");
    await until(async () => (await answers(studio, id)).some((answer) => answer.text === "Continued on the fallback."), "the request to continue on the fallback");
    assert.match(textOf((await (await studio.conversations.conversation(id)).context(BG)).messages as Message[]), /Continue the request you were working on\. This request runs on faux-backup\/backup-1 because .* reached its usage limit/);
    assert.match(sections, /This request runs on faux-backup\/backup-1/, "the agent is told while it runs on the fallback");
    const handle = await studio.conversations.conversation(id);
    const notices = (await (await studio.harness.conversation(handle.id, BG))!.entries({ order: "ascending" }, 100, undefined, BG)).items.filter((entry) => entry.kind === "raqs.notice").map((entry) => (entry.data as { text: string }).text);
    assert.deepEqual(notices.filter((text) => text.startsWith("This request goes on with")).length, 1, "the user's conversation says once where it moved (§136)");
    assert.match(notices.find((text) => text.startsWith("This request goes on with"))!, /^This request goes on with faux-backup\/backup-1: .*'s service reached its usage limit\.$/);
    limited = false;
    await until(async () => !(await studio.conversations.busy(id)), "the conversation to settle");
    await studio.conversations.send(id, "and now?");
    await until(async () => (await answers(studio, id)).some((answer) => answer.text === "Primary answer again."), "the first model to answer the next message");
    const state = (await studio.harness.snapshot(FallbackDoc, conversationId(id)!, BG))!;
    assert.equal(state.from, undefined, "switched back");
  } finally {
    await studio.close();
  }
});

test("a unit whose model reaches its usage limit goes on, on the fallback, instead of failing", async () => {
  const opening = (messages: readonly Message[]) => {
    const first = messages.find((message) => message.role === "user");
    return !first ? "" : typeof first.content === "string" ? first.content : JSON.stringify(first.content);
  };
  const models = withBackup(
    ({ messages, last, text }) => {
      if (opening(messages).includes("Read the appendix")) return failure("insufficient_quota: usage limit reached");
      if (last.role === "user" && text.includes("[Work unit u1")) return say("The reader finished.");
      if (last.role === "user") return call("work_start", { title: "Read the appendix", objective: "Read the appendix and summarize it." });
      return say("Started.");
    },
    () => "Appendix read on the fallback: two cost tables.",
  );
  const studio = await openStudio(fixture, models, "fallback-unit");
  try {
    studio.settings.setModel(BACKUP, "fallback");
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Have a unit read the appendix");
    await until(async () => (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units.u1?.status === "done", "the unit to finish on the fallback");
    assert.equal((await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))!.units.u1!.summary, "Appendix read on the fallback: two cost tables.");
  } finally {
    await studio.close();
  }
});

test("a refused prompt never switches, and without a fallback nothing moves", async () => {
  const models = withBackup(({ last, text }) => (last.role === "user" && text.includes("refused test") ? failure("Invalid prompt: your prompt was flagged as potentially violating our usage policy") : say("Primary answer.")), () => "Should not answer.");
  const studio = await openStudio(fixture, models, "fallback-refused");
  try {
    studio.settings.setModel(BACKUP, "fallback");
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "refused test");
    await until(async () => !(await studio.conversations.busy(id)), "the request to end");
    assert.equal((await studio.harness.snapshot(FallbackDoc, conversationId(id)!, BG))?.to, undefined);
    studio.settings.clearFallback();
    const second = await studio.conversations.create();
    await studio.conversations.send(second.id, "busy test without a fallback");
    await until(async () => !(await studio.conversations.busy(second.id)), "the request to end");
    assert.equal((await studio.harness.snapshot(FallbackDoc, conversationId(second.id)!, BG))?.to, undefined);
  } finally {
    await studio.close();
  }
});
