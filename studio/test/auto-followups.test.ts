// Suggested next steps by themselves (platform design §192): after a reply that came back to the user, whole and long
// enough, with nothing waiting and no reminder, zero to three next questions are made on the turn-end reading's model
// and kept with the request; the next message supersedes them. A short reply, an open question, a reminded turn and
// the switch off make none.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { autoFollowups, currentFollowups, followupsComing } from "../src/agent/aside.ts";
import type { Studio } from "../src/studio.ts";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

const systemText = (messages: readonly Message[]) =>
  messages.flatMap((message) => (message.role !== "system" ? [] : [typeof message.content === "string" ? message.content : message.content.map((part) => part.text).join(""), ...Object.values(message.sections ?? {}).filter((value): value is string => typeof value === "string")])).join("\n");

const LONG = "Momentum after costs lost 2.1% over the search period, with turnover near 18 times; the holdout was not looked at yet.";

/** A script for the conversation, its turn-end reading and the suggester: `ended` says how the reading reads the turn. */
function models(answer: (text: string) => ReturnType<typeof say>, ended: () => "comes_back_to_the_user" | "stopped_early" = () => "comes_back_to_the_user") {
  const suggested: string[] = [];
  const scripted = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (system.includes("Suggest zero to three useful next questions")) {
      suggested.push(text);
      return call("record_next_questions", { questions: ["Should the holdout be evaluated now?", "Would a 60-day lookback trade less?"] });
    }
    if (system.includes("ended its turn in a research conversation")) {
      const how = ended();
      return call("record_turn_end", how === "comes_back_to_the_user" ? { ended: how, why: "it answered" } : { ended: how, why: "it said it would measure the holdout and did not" });
    }
    return last.role === "user" ? answer(text) : say("Done.");
  }, { readsTurnEnds: true });
  return { scripted, suggested };
}

async function until(check: () => Promise<boolean>, what: string, ms = 30_000) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await delay(50);
  }
}

/** The turn and the reading after it are done: the reading and any suggestion run after the turn, detached. */
const settled = async (studio: Studio, id: string) => {
  await until(async () => !(await studio.conversations.busy(id)), "the turn to end");
  await studio.harness.waitForIdle(BG);
  await delay(1500);
};

test("a settled reply gets next questions by themselves, stale-root callbacks preserve them, and the next message supersedes them", async () => {
  let suggestionRound = 0;
  const suggested: string[] = [];
  const scripted = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (system.includes("Suggest zero to three useful next questions")) {
      suggested.push(text);
      suggestionRound += 1;
      return call("record_next_questions", {
        questions:
          suggestionRound === 1
            ? ["Should the holdout be evaluated now?", "Would a 60-day lookback trade less?"]
            : ["Compare 60-day lookback turnover sensitivity?"],
      });
    }
    if (system.includes("ended its turn in a research conversation")) {
      return call("record_turn_end", { ended: "comes_back_to_the_user", why: "it answered" });
    }
    return last.role === "user" ? say(LONG) : say("Done.");
  }, { readsTurnEnds: true });
  const studio = await openStudio(fixture, scripted, "auto-followups", { switches: { auto_followups: "on" } });
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "How did momentum do after costs?");
    await until(async () => (await currentFollowups(studio, id)) !== null, "the suggestions");
    const kept = (await currentFollowups(studio, id))!;
    assert.deepEqual(kept.questions, ["Should the holdout be evaluated now?", "Would a 60-day lookback trade less?"]);
    assert.equal(kept.auto, true);
    assert.equal(suggested.length, 1, "one suggestion call for one settled reply");
    assert.equal(await followupsComing(studio, id), false, "nothing is coming once they are kept");
    // A late callback for an earlier request is refused early without wasting a model call or erasing current suggestions.
    const stale = await autoFollowups(studio, id, studio.modelFor("turn_end_reading"), "an-earlier-request");
    assert.deepEqual(stale, [], "stale-root callback returns empty");
    assert.equal(suggested.length, 1, "stale-root callback must not spend a model call");
    const preserved = (await currentFollowups(studio, id))!;
    assert.deepEqual(preserved.questions, kept.questions, "current valid suggestions remain intact after stale callback");
    assert.equal(preserved.at, kept.at, "current valid suggestions metadata remains untouched");
    assert.equal(preserved.through_entry, kept.through_entry);
    // A real new user message immediately invalidates the prior turn's suggestions and builds fresh ones on settlement.
    await studio.conversations.send(id, "And with a 60-day lookback?");
    assert.equal(await currentFollowups(studio, id), null, "the next request supersedes them at once");
    await until(async () => suggested.length === 2 && (await currentFollowups(studio, id)) !== null, "the next reply's suggestions");
    assert.deepEqual((await currentFollowups(studio, id))!.questions, ["Compare 60-day lookback turnover sensitivity?"]);
  } finally {
    await studio.close();
  }
});

test("a short reply, a reminded turn and the switch off make none", async () => {
  let ended: "comes_back_to_the_user" | "stopped_early" = "comes_back_to_the_user";
  const { scripted, suggested } = models((text) => say(text.includes("Hello") ? "Hello. What should we research?" : LONG), () => ended);
  const studio = await openStudio(fixture, scripted, "auto-followups-none", { switches: { auto_followups: "on" } });
  const off = models(() => say(LONG));
  const quiet = await openStudio(fixture, off.scripted, "auto-followups-off");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Hello");
    await settled(studio, id);
    assert.equal(suggested.length, 0, "a reply under 80 characters gets none");
    ended = "stopped_early";
    await studio.conversations.send(id, "Measure the holdout");
    await settled(studio, id);
    assert.equal(suggested.length, 0, "a turn the reading finds stopped early is reminded, not given suggestions");
    const other = await quiet.conversations.create();
    await quiet.conversations.send(other.id, "How did momentum do after costs?");
    await settled(quiet, other.id);
    assert.equal(off.suggested.length, 0, "with the switch off, none are made");
    assert.equal(await followupsComing(quiet, other.id), false, "with the switch off nothing is coming, so the page offers the user's own request");
    assert.equal(await currentFollowups(quiet, other.id), null);
  } finally {
    await studio.close();
    await quiet.close();
  }
});

test("a reply that ends on the conversation's open question makes none", async () => {
  const { scripted, suggested } = models(() => call("ask_user", { question: `${LONG} Evaluate the holdout now?`, options: ["Go ahead", "Change the settings"], recommended: "Go ahead", why: "The search result is settled" }));
  const studio = await openStudio(fixture, scripted, "auto-followups-question", { switches: { auto_followups: "on" } });
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.update(id, { decisions: "approve" });
    await studio.conversations.send(id, "Measure momentum, then ask me before the holdout");
    await settled(studio, id);
    assert.equal(suggested.length, 0, "the user's move is the open question, not a suggestion");
  } finally {
    await studio.close();
  }
});

test("a reply that ends its turn by presenting a deliverable is whole and gets them", async () => {
  // 10-30 on QA 8904: the last message carried the summary and a present call that ends the turn, so it was toolUse.
  const { scripted, suggested } = models(() => fauxAssistantMessage([fauxText(LONG), fauxToolCall("present", { kind: "dataset", id: "data-0000000000000000000a" })], { stopReason: "toolUse" }));
  const studio = await openStudio(fixture, scripted, "auto-followups-present", { switches: { auto_followups: "on" } });
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Summarise where the reversal research stands");
    await until(async () => (await currentFollowups(studio, id)) !== null, "the suggestions");
    assert.equal(suggested.length, 1);
  } finally {
    await studio.close();
  }
});
