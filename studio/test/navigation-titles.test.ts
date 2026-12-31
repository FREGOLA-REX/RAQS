import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { conversationId } from "../src/agent/documents.ts";
import { replyText } from "../src/agent/outputs.ts";
import { type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => { fixture = await startEngine(); });
after(async () => { await fixture.close(); });
const isTitle = (prompt?: string) => prompt?.startsWith("Name this research conversation");
async function until(check: () => boolean | Promise<boolean>, label: string) {
  const end = Date.now() + 5000;
  while (!(await check())) { if (Date.now() > end) assert.fail(label); await delay(20); }
}

test("background_summaries off prevents first-message naming, including autoTitle conversations", async () => {
  let calls = 0;
  const models = scriptedModels(() => say("Controlled answer."));
  const complete = models.completeSimple.bind(models);
  models.completeSimple = async (model, context, options) => {
    if (isTitle(context.systemPrompt)) calls++;
    return complete(model, context, options);
  };
  const studio = await openStudio(fixture, models, "navigation-title-off");
  try {
    const c = await studio.conversations.create("Read the retained note", { autoTitle: true });
    await studio.conversations.send(c.id, "Read the retained note");
    await studio.harness.waitForIdle(BG);
    assert.equal(calls, 0);
    assert.equal(await studio.conversations.titleEarlier(), 0);
    assert.equal(calls, 0, "an explicit historical naming request respects the same switch");
  } finally { await studio.close(); }
});

test("a cancelled conversation title settles before close and remains eligible for the same original on restart", async () => {
  const began = Promise.withResolvers<void>(), held = Promise.withResolvers<ReturnType<typeof say>>();
  let aborted = false, settled = false, calls = 0;
  const models = scriptedModels(() => say("Controlled answer."));
  const complete = models.completeSimple.bind(models);
  models.completeSimple = async (model, context, options) => {
    if (!isTitle(context.systemPrompt)) return complete(model, context, options);
    calls++; began.resolve();
    options?.signal?.addEventListener("abort", () => {
      aborted = true;
      void delay(30).then(() => { settled = true; held.resolve(say("A Late Title")); });
    }, { once: true });
    return held.promise;
  };
  let studio = await openStudio(fixture, models, "navigation-title-cancel", { switches: { background_summaries: "on" } });
  const opening = "Read the retained archive note";
  const c = await studio.conversations.create(opening, { autoTitle: true });
  try {
    await studio.conversations.send(c.id, opening);
    await began.promise;
    await studio.close();
    assert.equal(aborted, true, "the owner must signal its out-of-harness model");
    assert.equal(settled, true, "close must await that call's settlement");
    assert.equal(calls, 1);
  } finally { held.resolve(say("A Late Title")); }
  const seen: string[] = [];
  const next = scriptedModels(() => say("Controlled answer."));
  const nextComplete = next.completeSimple.bind(next);
  next.completeSimple = async (model, context, options) => {
    if (isTitle(context.systemPrompt)) { seen.push(JSON.stringify(context.messages)); return say("Retained Archive Source Review"); }
    return nextComplete(model, context, options);
  };
  studio = await openStudio(fixture, next, "navigation-title-cancel", { switches: { background_summaries: "on" } });
  try {
    await until(async () => (await studio.conversations.list()).some(x => x.id === c.id && x.title === "Retained Archive Source Review"), "restart did not name from the retained original");
    assert.equal(seen.length, 1);
    assert.ok(seen[0]!.includes(opening));
  } finally { await studio.close(); }
});


test("an output title is cancelled and drained while its saved original remains readable", async () => {
  const began = Promise.withResolvers<void>(), held = Promise.withResolvers<ReturnType<typeof say>>();
  let aborted = false, settled = false;
  const models = scriptedModels(() => say("The retained source has one dated observation; it establishes no later change."));
  const complete = models.completeSimple.bind(models);
  models.completeSimple = async (model, context, options) => {
    if (!context.systemPrompt?.startsWith("Name this result")) return complete(model, context, options);
    options?.signal?.addEventListener("abort", () => {
      aborted = true;
      void delay(30).then(() => { settled = true; held.resolve(say("A Late Output Name")); });
    }, { once: true });
    began.resolve(); return held.promise;
  };
  const studio = await openStudio(fixture, models, "navigation-output-cancel", { switches: { background_summaries: "on" } });
  const c = await studio.conversations.create("Review the dated observation");
  try {
    await studio.conversations.send(c.id, "Review the dated observation");
    await studio.harness.waitForIdle(BG);
    const view = await (await studio.conversations.conversation(c.id)).context(BG);
    const reply = view.entries.findLast(entry => replyText(entry).includes("one dated observation"))!;
    const saved = await studio.conversations.save(c.id, Number(reply.id), true);
    await studio.extensions.outputs.flush(conversationId(c.id)!);
    await began.promise;
    await studio.close();
    assert.equal(aborted, true);
    assert.equal(settled, true);
    assert.ok(saved.output, "saving a reply must return its canonical output identity");
    const original = await studio.engine.output(saved.output);
    assert.equal(original.title, "Review the dated observation");
    assert.ok(original.body);
    assert.ok(studio.files.read(original.body)?.includes("one dated observation"));
  } finally { held.resolve(say("A Late Output Name")); }
});

test("a user rename wins even when it repeats the provisional title while the model is running", async () => {
  const began = Promise.withResolvers<void>(), held = Promise.withResolvers<ReturnType<typeof say>>();
  const models = scriptedModels(() => say("Controlled answer."));
  const complete = models.completeSimple.bind(models);
  models.completeSimple = async (model, context, options) => {
    if (!isTitle(context.systemPrompt)) return complete(model, context, options);
    began.resolve(); return held.promise;
  };
  const studio = await openStudio(fixture, models, "navigation-rename", { switches: { background_summaries: "on" } });
  const opening = "Read the retained archive note";
  try {
    const c = await studio.conversations.create(opening, { autoTitle: true });
    await studio.conversations.send(c.id, opening); await began.promise;
    // Historical naming joins the admitted request; it cannot create a second title call.
    const naming = studio.conversations.titleEarlier();
    await studio.conversations.update(c.id, { title: opening });
    held.resolve(say("Model Generated Title"));
    assert.equal(await naming, 0, "the user chose the name before generation completed");
    assert.equal((await studio.conversations.list()).find(x => x.id === c.id)!.title, opening);
  } finally { held.resolve(say("Model Generated Title")); await studio.close(); }
});

test("concurrent first-message and historical naming use one actual original and one generated name", async () => {
  const began = Promise.withResolvers<void>(), held = Promise.withResolvers<ReturnType<typeof say>>();
  const requested: string[] = [];
  const models = scriptedModels(() => say("Controlled answer."));
  const complete = models.completeSimple.bind(models);
  models.completeSimple = async (model, context, options) => {
    if (!isTitle(context.systemPrompt)) return complete(model, context, options);
    requested.push(JSON.stringify(context.messages)); began.resolve(); return held.promise;
  };
  const studio = await openStudio(fixture, models, "navigation-concurrent", { switches: { background_summaries: "on" } });
  try {
    const c = await studio.conversations.create("Read the retained archive", { autoTitle: true });
    await Promise.all([studio.conversations.send(c.id, "Read the retained archive for source dates."), studio.conversations.send(c.id, "Read the retained archive for coverage limits.")]);
    await began.promise; await studio.harness.waitForIdle(BG);
    const first = (await (await studio.conversations.conversation(c.id)).context(BG)).messages.find(x => x.role === "user")!;
    const original = typeof first.content === "string" ? first.content : first.content.filter(x => x.type === "text").map(x => x.text).join("");
    const naming = studio.conversations.titleEarlier();
    held.resolve(say("Retained Archive Source Review")); await naming;
    assert.equal(requested.length, 1, "one source owner names the conversation once");
    assert.ok(requested[0]!.includes(original));
    assert.equal((await studio.conversations.list()).find(x => x.id === c.id)!.title, "Retained Archive Source Review");
  } finally { held.resolve(say("Retained Archive Source Review")); await studio.close(); }
});


test("an explicitly fixed conversation name is not offered to historical automatic naming", async () => {
  let titleCalls = 0;
  const models = scriptedModels(() => say("Controlled answer."));
  const complete = models.completeSimple.bind(models);
  models.completeSimple = async (model, context, options) => {
    if (isTitle(context.systemPrompt)) { titleCalls++; return say("Unrequested Replacement"); }
    return complete(model, context, options);
  };
  const studio = await openStudio(fixture, models, "navigation-fixed-name", { switches: { background_summaries: "on" } });
  const chosen = "Read the retained source";
  try {
    const c = await studio.conversations.create(chosen, { autoTitle: false });
    await studio.conversations.send(c.id, chosen); await studio.harness.waitForIdle(BG);
    await studio.conversations.titleEarlier();
    assert.equal(titleCalls, 0, "a fixed name remains owned by its caller even when it matches the message opening");
    assert.equal((await studio.conversations.list()).find(x => x.id === c.id)!.title, chosen);
  } finally { await studio.close(); }
});
