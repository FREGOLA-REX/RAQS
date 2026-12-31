// Questions that name their recommendation, and the conversation's mode (platform design §72, §191): ask_user refuses
// options with neither a recommendation nor needs_user; "auto" answers a unit's question at once and keeps the decision
// where the assistant and the user read it; a question only the user can answer always waits. "approve" waits for the
// user; its timed "decide after N hours" was retired with the page that offered it (§191.4).

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { conversationId, TurnDoc } from "../src/agent/documents.ts";
import { backgroundRoot, DecisionsDoc, UnitInfoDoc, type UnitStatus, WorkDoc } from "../src/agent/work.ts";
import type { Studio } from "../src/studio.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

const opening = (messages: readonly Message[]) => {
  const first = messages.find((message) => message.role === "user");
  return !first ? "" : typeof first.content === "string" ? first.content : JSON.stringify(first.content);
};

const systemOf = (messages: readonly Message[]) =>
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

async function unit(studio: Studio, copilot: string, name: string) {
  const record = (await studio.harness.snapshot(WorkDoc, conversationId(copilot)!, BG))?.units[name];
  const info = record ? await studio.harness.snapshot(UnitInfoDoc, conversationId(record.conversation)!, BG) : undefined;
  return { status: record?.status as UnitStatus | undefined, summary: record?.summary, info, conversation: record?.conversation };
}

const decisions = async (studio: Studio, id: string) => (await studio.harness.snapshot(DecisionsDoc, conversationId(id)!, BG))?.items ?? [];

test("a question with options names its recommendation or that only the user can answer it, and goes up with it", async () => {
  const refusals: string[] = [];
  const copilotInputs: string[] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    if (opening(messages).includes("Pick the window")) {
      if (last.role === "toolResult" && text.includes("Name the option you recommend")) {
        refusals.push(text);
        return call("ask_user", { question: "Which window?", options: ["Short", "Long"], recommended: "Long", why: "More history to estimate from" });
      }
      if (last.role === "user" && text.includes("Answer to your question")) return say("Used the long window.");
      if (last.role === "user") return call("ask_user", { question: "Which window?", options: ["Short", "Long"] });
      return say("Asked.");
    }
    if (last.role === "user" && text.includes("Question for the user")) {
      copilotInputs.push(text);
      return say("Which window should the reader use? It recommends Long: more history to estimate from.");
    }
    if (last.role === "user") return call("work_start", { title: "Pick the window", objective: "Pick the window and ask the user which." });
    return say("Started.");
  });
  const studio = await openStudio(fixture, models, "recommend");
  try {
    const { id } = await studio.conversations.create();
    // A question waits for the user only when the conversation asks for approval (§191); Auto, the default, takes its recommendation.
    await studio.conversations.update(id, { decisions: "approve" });
    await studio.conversations.send(id, "Read with the right window");
    await until(async () => (await unit(studio, id, "u1")).status === "waiting_input", "the unit to wait for the user");
    // Its report reaches the user's agent after the unit's record says it waits.
    await until(async () => copilotInputs.length > 0, "the question to reach the user's agent");
    assert.equal(refusals.length, 1, "options without a recommendation or needs_user are refused once");
    const asked = (await unit(studio, id, "u1")).info!.question!;
    assert.equal(asked.recommended, "Long");
    assert.equal(asked.answered, false, "under ask, the default, the question waits");
    assert.ok(asked.origin?.endsWith("#1"));
    assert.ok(copilotInputs.some((input) => input.includes("Recommended: Long (More history to estimate from)")), "the recommendation reaches the user's agent");
    assert.deepEqual(await decisions(studio, id), []);
    // What each ran with keeps the setting its questions were settled under, so a replay settles them the same way (§213).
    assert.equal((await unit(studio, id, "u1")).info!.execution!.decisions, "approve");
    assert.equal((await studio.harness.snapshot(TurnDoc, conversationId(id)!, BG))?.execution?.decisions, "approve");
  } finally {
    await studio.close();
  }
});

test("under recommended, a unit's question takes its recommendation at once; the assistant is told and the decision kept", async () => {
  let workSection = "";
  const models = scriptedModels(({ messages, last, text }) => {
    if (opening(messages).includes("Pick the window")) {
      if (last.role === "toolResult" && text.includes("Decided: Long")) return say("Read with the long window, decided for the user by their setting: momentum decays within a month (p. 4).");
      if (last.role === "user") return call("ask_user", { question: "Which window?", options: ["Short", "Long"], recommended: "Long", why: "More history to estimate from" });
      return say("Asked.");
    }
    if (last.role === "user" && text.includes("[Work unit u1")) {
      workSection = systemOf(messages);
      return say("Done: the long window was taken by your setting.");
    }
    if (last.role === "user") return call("work_start", { title: "Pick the window", objective: "Pick the window and ask the user which." });
    return say("Started.");
  });
  const studio = await openStudio(fixture, models, "recommended");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.update(id, { decisions: "auto" });
    await studio.conversations.send(id, "Read with the right window");
    await until(async () => (await unit(studio, id, "u1")).status === "done", "the unit to go on and finish without waiting");
    const seen = await unit(studio, id, "u1");
    assert.equal(seen.info!.question!.answered, true);
    assert.deepEqual({ ...seen.info!.question!.decided, at: 0 }, { by: "platform", choice: "Long", at: 0, because: "setting" });
    const kept = await decisions(studio, id);
    assert.equal(kept.length, 1);
    assert.equal(kept[0]!.choice, "Long");
    assert.equal(kept[0]!.why, "More history to estimate from");
    await until(async () => workSection !== "", "the assistant to read the unit's report");
    assert.match(workSection, /This conversation runs on Auto/);
    assert.match(workSection, /What the request itself says comes first: when it asks to see the plan or to be asked before work starts/, "a request that asks to see the plan first is not carried through unasked (X2)");
    assert.match(workSection, /Decided for the user in this request[\s\S]*u1 "Pick the window": Which window\? → Long \(More history to estimate from\)/);
  } finally {
    await studio.close();
  }
});

test("a question only the user can answer waits on Auto, and may carry advice the user sees but nobody takes (§223)", async () => {
  const models = scriptedModels(({ messages, last }) => {
    if (opening(messages).includes("Ask for the account")) {
      if (last.role === "user") return call("ask_user", { question: "Which broker account should the costs follow?", options: ["Margin account", "Cash account"], recommended: "Cash account", why: "Its fees are the ones on file", needs_user: true });
      return say("Asked.");
    }
    if (last.role === "user") return call("work_start", { title: "Ask for the account", objective: "Ask for the account the costs follow." });
    return say("Waiting for the answer.");
  });
  const studio = await openStudio(fixture, models, "needs-user");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.update(id, { decisions: "auto" });
    await studio.conversations.send(id, "Use my own account's costs");
    await until(async () => (await unit(studio, id, "u1")).status === "waiting_input", "the unit to wait for the user");
    const asked = (await unit(studio, id, "u1")).info!.question!;
    assert.equal(asked.needsUser, true);
    assert.equal(asked.recommended, "Cash account", "the advice is kept for the user to read");
    assert.equal(asked.why, "Its fees are the ones on file");
    assert.equal(asked.answered, false);
    assert.equal(asked.decided, undefined);
    assert.deepEqual(await decisions(studio, id), []);
    const parent = await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG);
    const report = JSON.stringify(parent?.units.u1);
    assert.match(report, /Recommended: Cash account \(Its fees are the ones on file\)/);
    assert.match(report, /Only the user can answer this/);
  } finally {
    await studio.close();
  }
});

test("a relayed question the user answers keeps their answer where it waited and at the unit that asked (§139)", async () => {
  const models = scriptedModels(({ messages, last, text }) => {
    const first = opening(messages);
    if (first.includes("Read part one and ask which window")) {
      if (last.role === "user" && text.includes("Answer to your question")) return say(`Read with the ${text.includes("Short") ? "short" : "long"} window.`);
      if (last.role === "user") return call("ask_user", { question: "Which window should I use?", options: ["Short", "Long"], recommended: "Long", why: "More history" });
      return say("Asked.");
    }
    if (first.includes("Read the report in parts")) {
      if (last.role === "user" && text.includes("Answer to the question your unit u1 asked")) return call("work_send", { unit: "u1", message: text.includes("Short") ? "Short." : "Long." });
      if (last.role === "toolResult" && last.toolName === "work_send") return say("Passed it on.");
      if (last.role === "user" && text.includes("[Work unit u1")) return say("Combined with the user's window.");
      if (last.role === "user" && text.includes("Your own units wait")) return say("Still waiting for the reader.");
      if (last.role === "user") return call("work_start", { title: "Read part one", objective: "Read part one and ask which window to use." });
      return say("Waiting for the reader.");
    }
    if (last.role === "user" && text.startsWith("Coordinate a reading")) return call("work_start", { title: "Coordinate the reading", objective: "Read the report in parts and combine the findings." });
    return say("Asked the user.");
  });
  const studio = await openStudio(fixture, models, "relayed-user-answer");
  try {
    const { id } = await studio.conversations.create();
    // A question waits for the user only when the conversation asks for approval (§191); Auto, the default, takes its recommendation.
    await studio.conversations.update(id, { decisions: "approve" });
    await studio.conversations.send(id, "Coordinate a reading that needs a choice");
    await until(async () => (await unit(studio, id, "u1")).info?.question?.relayed === "u1" && (await unit(studio, id, "u1")).status === "waiting_input", "the question to wait at the coordinator", 90_000);
    const conversation = await studio.conversations.conversation(id);
    await studio.extensions.work.send(studio.harness, conversation, "u1", "Short", false, BG, (await unit(studio, id, "u1")).info!.question!.id);
    await until(async () => (await unit(studio, id, "u1")).status === "done", "the answer to go down and the work to finish", 90_000);
    const coordinator = await unit(studio, id, "u1");
    assert.deepEqual([coordinator.info!.question!.decided?.by, coordinator.info!.question!.decided?.choice], ["user", "Short"]);
    const reader = (await studio.harness.snapshot(WorkDoc, conversationId(coordinator.conversation!)!, BG))!.units.u1!;
    assert.equal(reader.summary, "Read with the short window.");
    const asked = (await studio.harness.snapshot(UnitInfoDoc, conversationId(reader.conversation)!, BG))!.question!;
    assert.equal(asked.answered, true, "the coordinator passed it down");
    assert.deepEqual([asked.decided?.by, asked.decided?.choice], ["user", "Short"], "the asker's copy keeps the user's answer, not the coordinator's relay");
    assert.deepEqual(await decisions(studio, id), []);
  } finally {
    await studio.close();
  }
});

test("background work is work with nobody there to ask", () => {
  assert.equal(backgroundRoot("round:r-1"), true);
  assert.equal(backgroundRoot("schedule:s-1:2026-10-26"), true);
  assert.equal(backgroundRoot("4466/abc"), false);
  assert.equal(backgroundRoot(undefined), false);
});
