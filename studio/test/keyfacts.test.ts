// Key facts of a conversation, kept word for word (platform design §76): a decision the user settled is kept in their
// words and a later one supersedes it; a study's conclusion is kept as the study recorded it and a newer study of the
// same question supersedes it; every request reads the current facts; a take-back retracts its request's facts.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { conversationId } from "../src/agent/documents.ts";
import { KeyFactsDoc, recordResult, retractRequest } from "../src/agent/keyfacts.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

const sectionsOf = (messages: readonly Message[]) =>
  messages
    .filter((message) => message.role === "system")
    .flatMap((message) => Object.values(message.sections ?? {}))
    .join("\n");

async function until(check: () => Promise<boolean>, what: string, ms = 60_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await delay(50);
  }
}

test("a decision is kept in the user's words, read by every later request, and superseded by a newer one", async () => {
  const seen: string[] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    if (last.role === "user") seen.push(sectionsOf(messages));
    if (last.role === "user" && text.startsWith("Costs as our desk standard")) return call("key_fact_save", { text: "The user: \"成本按我们的标准\" (the desk's standard costs)", about: "costs" });
    if (last.role === "user" && text.startsWith("Use 10 bps slippage from now on")) return call("key_fact_save", { text: "The user: \"from now on use 10 bps slippage per side\"", about: "costs", replaces: "k1" });
    if (last.role === "toolResult" && last.toolName === "key_fact_save") return say("Kept.");
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "keyfacts-decisions");
  try {
    const { id } = await studio.conversations.create();
    const facts = async () => (await studio.harness.snapshot(KeyFactsDoc, conversationId(id)!, BG))?.facts ?? [];
    await studio.conversations.send(id, "Costs as our desk standard, please.");
    await until(async () => (await facts()).length === 1 && !(await studio.conversations.busy(id)), "the decision to be kept");
    await studio.conversations.send(id, "What do we know so far?");
    await until(async () => seen.length >= 2 && !(await studio.conversations.busy(id)), "the next request");
    assert.match(seen.at(-1)!, /Key facts of this conversation, word for word[\s\S]*k1 decision on costs: The user: "成本按我们的标准"/);
    await studio.conversations.send(id, "Use 10 bps slippage from now on.");
    await until(async () => (await facts()).length === 2 && !(await studio.conversations.busy(id)), "the newer decision");
    const [first, second] = await facts();
    assert.equal(first!.status, "superseded");
    assert.equal(second!.status, "current");
    await studio.conversations.revert(id);
    assert.deepEqual((await facts()).map((fact) => fact.status), ["current", "reverted"], "taking back the replacement restores the earlier decision");
    await studio.conversations.send(id, "Which cost decision applies now?");
    await until(async () => seen.length >= 4 && !(await studio.conversations.busy(id)), "the request after take-back");
    assert.match(seen.at(-1)!, /k1 decision on costs/);
    assert.doesNotMatch(seen.at(-1)!, /k2 decision on costs/);
  } finally {
    await studio.close();
  }
});

test("a study's conclusion is kept as recorded, and a newer study of the same question supersedes it", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("Noted.")), "keyfacts-results");
  try {
    const { id } = await studio.conversations.create();
    const conversation = conversationId(id)!;
    await studio.harness.commit(async (tx) => {
      await recordResult(tx, conversation, { title: "SSE 50 momentum after costs", study: "study-a", conclusion: "The 60-day rule trailed the equal-weight universe by 5.7%." });
      await recordResult(tx, conversation, { title: "SSE 50 momentum after costs", study: "study-a", conclusion: "The 60-day rule trailed the equal-weight universe by 5.7%." });
    }, BG);
    let facts = (await studio.harness.snapshot(KeyFactsDoc, conversation, BG))!.facts;
    assert.equal(facts.length, 1, "a study is kept once");
    assert.equal(facts[0]!.text, "SSE 50 momentum after costs (study study-a): The 60-day rule trailed the equal-weight universe by 5.7%.");
    await studio.harness.commit(async (tx) => {
      await recordResult(tx, conversation, { title: "SSE 50 momentum after costs", study: "study-b", conclusion: "Rerun at 10 bps: the 20-day rule led by 6.2%." });
    }, BG);
    facts = (await studio.harness.snapshot(KeyFactsDoc, conversation, BG))!.facts;
    assert.deepEqual(facts.map((fact) => [fact.source, fact.status]), [["study-a", "superseded"], ["study-b", "current"]]);
  } finally {
    await studio.close();
  }
});

test("a take-back retracts the facts its request made", async () => {
  const models = scriptedModels(({ last, text }) => {
    if (last.role === "user" && text.startsWith("Only CSI 300 names")) return call("key_fact_save", { text: "The user: \"only CSI 300 names\"", about: "universe" });
    if (last.role === "toolResult" && last.toolName === "key_fact_save") return say("Kept.");
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "keyfacts-revert");
  try {
    const { id } = await studio.conversations.create();
    const facts = async () => (await studio.harness.snapshot(KeyFactsDoc, conversationId(id)!, BG))?.facts ?? [];
    await studio.conversations.send(id, "Only CSI 300 names from now on.");
    await until(async () => (await facts()).length === 1 && !(await studio.conversations.busy(id)), "the decision to be kept");
    await studio.conversations.revert(id);
    assert.equal((await facts())[0]!.status, "reverted");
  } finally {
    await studio.close();
  }
});

test("taking back a result replacement restores its lineage, including replacements already superseded in that request", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("Noted.")), "keyfacts-result-revert");
  try {
    const { id } = await studio.conversations.create();
    const conversation = conversationId(id)!;
    await studio.harness.commit(async (tx) => {
      for (const [study, root] of [["study-a", "r1"], ["study-b", "r2"], ["study-c", "r2"], ["study-d", "r3"]]) {
        await recordResult(tx, conversation, { title: "Momentum net of costs", study: study!, root: root!, conclusion: `Verdict from ${study}` });
      }
      await retractRequest(tx, conversation, "r2");
    }, BG);
    let facts = (await studio.harness.snapshot(KeyFactsDoc, conversation, BG))!.facts;
    assert.deepEqual(facts.map((fact) => fact.status), ["superseded", "reverted", "reverted", "current"], "the later surviving study still supersedes the original");
    await studio.harness.commit(async (tx) => {
      await retractRequest(tx, conversation, "r3");
      await retractRequest(tx, conversation, "r2");
    }, BG);
    facts = (await studio.harness.snapshot(KeyFactsDoc, conversation, BG))!.facts;
    assert.deepEqual(facts.map((fact) => fact.status), ["current", "reverted", "reverted", "reverted"]);
  } finally {
    await studio.close();
  }
});

test("a long study conclusion is stored verbatim and its bounded prompt names the source to read", async () => {
  const seen: string[] = [];
  const studio = await openStudio(fixture, scriptedModels(({ messages }) => { seen.push(sectionsOf(messages)); return say("Noted."); }), "keyfacts-long-result");
  try {
    const { id } = await studio.conversations.create();
    const conclusion = `The estimate was positive. ${"Evidence and sensitivity checks. ".repeat(180)}However, the result fails the sealed holdout and is not accepted.`;
    await studio.harness.commit(async (tx) => {
      await recordResult(tx, conversationId(id)!, { title: "Momentum net of costs", study: "study-long", conclusion });
    }, BG);
    const fact = (await studio.harness.snapshot(KeyFactsDoc, conversationId(id)!, BG))!.facts[0]!;
    assert.equal(fact.text, `Momentum net of costs (study study-long): ${conclusion}`);
    await studio.conversations.send(id, "What conclusion should I read?");
    await until(async () => seen.length > 0 && !(await studio.conversations.busy(id)), "the source pointer");
    assert.match(seen.at(-1)!, /read study study-long/i);
  } finally {
    await studio.close();
  }
});
