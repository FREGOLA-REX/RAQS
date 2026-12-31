// §3.4 Episode Lifecycle Slice 1 (Main Conversation Only):
// 1. Normal compaction archives clean Q&A turns verbatim into EpisodeDoc + episodes table (wrong=false, origin="compaction"),
//    searchable via episode_find and readable verbatim via episode_read, while sub-Work units stay untouched.
// 2. Off-track soft restart strictly separates retention rules: clean earlier parts stay verbatim (no duplication with
//    compaction-archived parts), while the off-track tail keeps ONLY user words (zero abandoned assistant reasoning).
// 3. Hard penetration of withdrawn memories and memory_recall=off across compaction input/summary, archived episodes,
//    episode_find/episode_read, soft restart handoff, and subsequent turn request.messages (both forget-before-compact
//    and forget-after-compact!).
// 4. Switch modes: restart_only and shadow respect their boundaries cleanly.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { conversationId } from "../src/agent/documents.ts";
import { archiveCompactedParts, cut, EpisodeDoc, partsAfter, type Request, unarchivedRequests } from "../src/agent/episodes.ts";
import { WorkDoc } from "../src/agent/work.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

// Recent filler large enough to exceed pi-durable's keepRecentTokens (~20k tokens ~= 80k chars) so earlier turns compact!
const COMPACT_FILLER = "Recent working log detail for context window sizing. ".repeat(1800);

const systemPromptOf = (messages: readonly Message[]) =>
  messages.filter((m) => m.role === "system").map((m) => String(m.content)).join("\n");

test("archiveCompactedParts keeps all clean cuts (wrong=false, origin=compaction) separately from partsAfter soft-restart discard rules", () => {
  const r1: Request = { root: "c/r1", said: "Check CSI 300 momentum", answer: "Net Sharpe 1.42 after 5 bps costs.", plan: false, entry: "1", at: 1 };
  const r2: Request = { root: "c/r2", said: "Now check value tilt", answer: "Net Sharpe 1.18 with 12% max drawdown.", plan: false, entry: "3", at: 2 };
  const r3: Request = { root: "c/r3", said: "Try reverse signal", answer: "ABANDONED_WRONG_REASONING", plan: false, entry: "5", at: 3 };

  const archived = archiveCompactedParts([], [r1, r2], [
    { start: 0, end: 0, topic: "CSI 300 momentum" },
    { start: 1, end: 1, topic: "Value tilt" },
  ]);
  assert.equal(archived.parts.length, 2);
  assert.deepEqual(archived.parts.map((p) => [p.id, p.origin, p.wrong ?? false]), [
    ["e1", "compaction", false],
    ["e2", "compaction", false],
  ]);
  assert.match(archived.parts[0]!.text, /Net Sharpe 1\.42/);
  assert.match(archived.parts[1]!.text, /Net Sharpe 1\.18/);

  // Deduplicating already-archived roots before a subsequent off-track soft restart:
  const remaining = unarchivedRequests(archived.parts, [r1, r2, r3]);
  assert.deepEqual(remaining.map((r) => r.root), ["c/r3"]);
  const afterRestart = partsAfter(archived.parts, remaining, [{ start: 0, end: 0, topic: "Reverse signal" }]);
  assert.deepEqual(afterRestart.map((p) => [p.id, p.origin, p.wrong ?? false]), [
    ["e1", "compaction", false],
    ["e2", "compaction", false],
    ["e3", "restart", true],
  ]);
  assert.equal(afterRestart[2]!.text, "User: Try reverse signal");
  assert.doesNotMatch(afterRestart[2]!.text, /ABANDONED_WRONG_REASONING/);
});

test("normal compaction archives clean conclusions retrievable via episode_find/episode_read, and a later soft restart drops only off-track reasoning without duplicating archived parts", async () => {
  const compactionSummaries: string[] = [];
  let episodeFindOut = "";
  let episodeReadOut = "";
  const models = scriptedModels(({ messages, last, text }) => {
    const sys = systemPromptOf(messages);
    if (sys.includes("You summarize the earlier part of a working conversation")) {
      return say("Compact ledger: CSI 300 momentum study completed; see archived parts for full numbers.");
    }
    if (sys.includes("say where its topics change")) {
      return say('{"starts":[1],"topics":{"0":"CSI 300 momentum study","1":"Recent sizing log"}}');
    }
    if (last.role === "user") {
      if (text.includes("Run CSI 300 momentum")) return say("Verified clean conclusion: CSI 300 20-day momentum delivered net Sharpe 1.64 and max drawdown -8.3% across 2018-2025.");
      if (text.includes("KEEP_RECENT_PADDING")) return say(COMPACT_FILLER);
      if (text.includes("FIND_EPISODE")) return call("episode_find", { query: "CSI 300 momentum Sharpe 1.64" });
      if (text.includes("READ_EPISODE")) return call("episode_read", { id: "e1" });
      if (text.includes("Off-track experiment")) return say("WRONG_OFFTRACK_HYPOTHESIS_DO_NOT_REUSE: multiply leverage by 10x and ignore stamp duty.");
    }
    if (last.role === "toolResult" && last.toolName === "episode_find") {
      episodeFindOut = text;
      return say("Found episode.");
    }
    if (last.role === "toolResult" && last.toolName === "episode_read") {
      episodeReadOut = text;
      return say("Read episode.");
    }
    return say("Noted.");
  });

  const studio = await openStudio(fixture, models, "episode-compaction-and-restart");
  try {
    const { id } = await studio.conversations.create("Compaction Archive + Restart");
    const conv = await studio.conversations.conversation(id);

    // Turn 1: Clean conclusion to be compacted & archived.
    await studio.conversations.send(id, "Run CSI 300 momentum check");
    await studio.harness.waitForIdle(BG);

    // Turn 2: Large recent turn so pi-durable compaction cuts right after Turn 1!
    await studio.conversations.send(id, "KEEP_RECENT_PADDING");
    await studio.harness.waitForIdle(BG);

    // Trigger real pi-durable compaction!
    const compactTask = await conv.compact(undefined, BG);
    await studio.harness.waitForTask(compactTask, BG);
    await studio.harness.waitForIdle(BG);

    // Verify compaction archived Turn 1 cleanly into EpisodeDoc (wrong=false, origin="compaction") and summary carries pointer!
    const afterCompact = await conv.context(BG);
    const compactSummaryMsg = afterCompact.messages.find((m) => m.role === "user" && JSON.stringify(m.content).includes("<summary>"));
    const compactSummaryText = JSON.stringify(compactSummaryMsg?.content ?? "");
    compactionSummaries.push(compactSummaryText);
    assert.match(compactSummaryText, /Earlier parts archived verbatim/, "compaction summary points to archived verbatim episodes");
    assert.match(compactSummaryText, /- e1:/);

    const storedAfterCompact = (await studio.harness.snapshot(EpisodeDoc, conv.id, BG))?.parts ?? [];
    assert.equal(storedAfterCompact.length, 1);
    assert.equal(storedAfterCompact[0]!.id, "e1");
    assert.equal(storedAfterCompact[0]!.origin, "compaction");
    assert.equal(storedAfterCompact[0]!.wrong ?? false, false);
    assert.match(storedAfterCompact[0]!.text, /net Sharpe 1\.64 and max drawdown -8\.3%/);

    // Verify model can find and read clean archived conclusion verbatim via episode_find + episode_read!
    await studio.conversations.send(id, "FIND_EPISODE");
    await studio.harness.waitForIdle(BG);
    const found = JSON.parse(episodeFindOut) as { parts: { id: string; origin?: string; wrong?: boolean }[] };
    assert.equal(found.parts[0]?.id, "e1");
    assert.equal(found.parts[0]?.origin, "compaction");
    assert.equal(found.parts[0]?.wrong ?? false, false);

    await studio.conversations.send(id, "READ_EPISODE");
    await studio.harness.waitForIdle(BG);
    const readPage = JSON.parse(episodeReadOut) as { id: string; text: string; origin?: string; wrong: boolean };
    assert.equal(readPage.id, "e1");
    assert.equal(readPage.origin, "compaction");
    assert.equal(readPage.wrong, false);
    assert.match(readPage.text, /net Sharpe 1\.64 and max drawdown -8\.3%/);

    // Now the conversation goes off-track -> user clicks Start fresh (soft restart)!
    await studio.conversations.send(id, "Off-track experiment: let's try 10x leverage");
    await studio.harness.waitForIdle(BG);
    const { handoff } = await studio.conversations.restart(id);
    assert.match(handoff, /## Earlier part e1:[\s\S]*net Sharpe 1\.64/, "clean compaction-archived e1 survives soft restart verbatim");
    assert.doesNotMatch(handoff, /WRONG_OFFTRACK_HYPOTHESIS_DO_NOT_REUSE/, "abandoned off-track assistant reasoning is completely dropped");
    assert.match(handoff, /Off-track experiment: let's try 10x leverage/, "off-track tail retains user words");

    const storedAfterRestart = (await studio.harness.snapshot(EpisodeDoc, conv.id, BG))?.parts ?? [];
    assert.equal(storedAfterRestart.filter((p) => p.text.includes("net Sharpe 1.64")).length, 1, "e1 is never duplicated on subsequent restart");
    assert.equal(storedAfterRestart.at(-1)!.wrong, true);
    assert.equal(storedAfterRestart.at(-1)!.origin, "restart");
    assert.doesNotMatch(storedAfterRestart.at(-1)!.text, /WRONG_OFFTRACK_HYPOTHESIS_DO_NOT_REUSE/);
  } finally {
    await studio.close();
  }
});

test("hard penetration across compaction & episodes: forget-before-compact, forget-after-compact, and memory_recall=off never re-supply withdrawn/disabled memories", async () => {
  const seenCompactionInputs: string[] = [];
  const seenTurnRequests: string[] = [];
  let secretId = "";
  let secret2Id = "";
  let activePinnedId = "";
  let lastFind = "";
  let lastRead = "";

  const models = scriptedModels(({ messages, last, text }) => {
    const sys = systemPromptOf(messages);
    if (sys.includes("You summarize the earlier part of a working conversation")) {
      seenCompactionInputs.push(JSON.stringify(messages));
      // Echo back whatever source text the summarizer saw so any leak would surface immediately in the summary!
      return say(`Compaction summary from input: ${text.slice(0, 600)}`);
    }
    if (last.role === "user") {
      seenTurnRequests.push(JSON.stringify(messages));
      if (text.includes("CLEAN_BASELINE")) return say("Clean baseline result: beta = 0.87.");
      if (text.includes("READ_SECRET_1")) return call("memory_read", { id: secretId });
      if (text.includes("READ_SECRET_2")) return call("memory_read", { id: secret2Id });
      if (text.includes("READ_ACTIVE")) return call("memory_read", { id: activePinnedId });
      if (text.includes("FORGET_1")) return call("memory_forget", { id: secretId });
      if (text.includes("FORGET_2")) return call("memory_forget", { id: secret2Id });
      if (text.includes("KEEP_RECENT_PADDING")) return say(COMPACT_FILLER);
      if (text.includes("FIND_S1")) return call("episode_find", { query: "emerald_vault_711" });
      if (text.includes("FIND_S2")) return call("episode_find", { query: "amber_vault_822" });
      if (text.includes("FIND_PIN")) return call("episode_find", { query: "crimson_guardrail_933" });
      if (text.includes("EP_READ:")) return call("episode_read", { id: text.split("EP_READ:")[1]!.trim() });
    }
    if (last.role === "toolResult" && last.toolName === "memory_read") {
      const parsed = JSON.parse(text) as { id: string; text: string };
      return say(`Applied remembered rule ${parsed.id}: ${parsed.text} Clean baseline result: beta = 0.87.`);
    }
    if (last.role === "toolResult" && last.toolName === "memory_forget") return say("Withdrawn cleanly.");
    if (last.role === "toolResult" && last.toolName === "episode_find") {
      lastFind = text;
      return say("Search done.");
    }
    if (last.role === "toolResult" && last.toolName === "episode_read") {
      lastRead = text;
      return say("Read done.");
    }
    return say("Continued cleanly.");
  });

  const studio = await openStudio(fixture, models, "episode-memory-hard-penetration");
  try {
    const project = await studio.engine.createProject({ name: "EpHardPen" });
    const { id } = await studio.conversations.create("HardPen Main", { project: project.id });
    const conv = await studio.conversations.conversation(id);

    // Turn 0: Clean memory-free baseline BEFORE any project memories exist!
    await studio.conversations.send(id, "Step 0 CLEAN_BASELINE");
    await studio.harness.waitForIdle(BG);

    const s1 = await studio.engine.saveMemory({
      scope: "project",
      owner: project.id,
      kind: "fact",
      text: "Top-secret emerald_vault_711 rule to forget before compaction.",
      applies: "EpHardPen secret 1",
      source: { conversation: "seed" },
    });
    const s2 = await studio.engine.saveMemory({
      scope: "project",
      owner: project.id,
      kind: "fact",
      text: "Top-secret amber_vault_822 rule to forget AFTER compaction archived it.",
      applies: "EpHardPen secret 2",
      source: { conversation: "seed" },
    });
    const pin = await studio.engine.saveMemory({
      scope: "project",
      owner: project.id,
      kind: "decision",
      text: "Standing crimson_guardrail_933 rule that must vanish when memory_recall is off.",
      applies: "EpHardPen standing",
      source: { conversation: "seed" },
    });
    secretId = String(s1.id);
    secret2Id = String(s2.id);
    activePinnedId = String(pin.id);

    // --- Scenario A: Read s1 -> Forget s1 -> Read s2 & active -> Compact ---
    await studio.conversations.send(id, "Step 1 READ_SECRET_1");
    await studio.harness.waitForIdle(BG);
    await studio.conversations.send(id, "Step 2 FORGET_1");
    await studio.harness.waitForIdle(BG);
    await studio.conversations.send(id, "Step 3 READ_SECRET_2");
    await studio.harness.waitForIdle(BG);
    await studio.conversations.send(id, "Step 4 READ_ACTIVE");
    await studio.harness.waitForIdle(BG);
    await studio.conversations.send(id, "KEEP_RECENT_PADDING");
    await studio.harness.waitForIdle(BG);

    const cTask = await conv.compact(undefined, BG);
    await studio.harness.waitForTask(cTask, BG);
    await studio.harness.waitForIdle(BG);

    // 1) Compaction summarizer input NEVER saw s1!
    assert.doesNotMatch(seenCompactionInputs.at(-1) ?? "", /emerald_vault_711/, "withdrawn memory never enters compaction summarizer");
    assert.doesNotMatch(seenCompactionInputs.at(-1) ?? "", new RegExp(secretId));

    // 2) Next turn request.messages NEVER sees s1 (not in compaction summary, not in history, not in system prompt)!
    await studio.conversations.send(id, "Continue after compaction");
    await studio.harness.waitForIdle(BG);
    const reqAfterCompact = seenTurnRequests.at(-1) ?? "";
    assert.doesNotMatch(reqAfterCompact, /emerald_vault_711/, "withdrawn memory never re-enters model after compaction");
    assert.doesNotMatch(reqAfterCompact, new RegExp(secretId));
    assert.match(reqAfterCompact, /beta = 0\.87/, "clean non-memory research result still survives");

    // 3) episode_find & episode_read on archived e1 have ZERO trace of s1!
    await studio.conversations.send(id, "Run FIND_S1");
    await studio.harness.waitForIdle(BG);
    assert.equal((JSON.parse(lastFind) as { parts: unknown[] }).parts.length, 0, "episode_find returns 0 hits for withdrawn s1");
    await studio.conversations.send(id, "EP_READ:e1");
    await studio.harness.waitForIdle(BG);
    assert.doesNotMatch(lastRead, /emerald_vault_711/);
    assert.doesNotMatch(lastRead, new RegExp(secretId));

    // --- Scenario B: s2 WAS archived inside e1 BEFORE forget -> now call memory_forget(s2) -> must IMMEDIATELY scrub e1 & engine episodes table! ---
    assert.match(lastRead, /amber_vault_822/, "before forgetting s2, archived e1 held it");
    await studio.conversations.send(id, "Now FORGET_2");
    await studio.harness.waitForIdle(BG);

    // Next turn request.messages must scrub s2 even from the ALREADY-STORED compaction summary & prior episode_read!
    await studio.conversations.send(id, "Continue after forgetting s2");
    await studio.harness.waitForIdle(BG);
    const reqAfterForget2 = seenTurnRequests.at(-1) ?? "";
    assert.doesNotMatch(reqAfterForget2, /amber_vault_822/, "forgetting s2 after compaction scrubs even the stored compaction summary and prior episode_read");
    assert.doesNotMatch(reqAfterForget2, new RegExp(secret2Id));

    // Archived e1 in EpisodeDoc & SQLite episodes table must ALSO be scrubbed immediately!
    await studio.conversations.send(id, "Run FIND_S2");
    await studio.harness.waitForIdle(BG);
    assert.equal((JSON.parse(lastFind) as { parts: unknown[] }).parts.length, 0, "episode_find returns 0 hits after post-compaction forget");
    await studio.conversations.send(id, "EP_READ:e1");
    await studio.harness.waitForIdle(BG);
    assert.doesNotMatch(lastRead, /amber_vault_822/, "episode_read has zero trace of post-compaction forgotten s2");
    assert.doesNotMatch(lastRead, new RegExp(secret2Id));

    // --- Scenario C: Flip memory_recall = off -> active crimson_guardrail_933 must vanish from next turn, episode_find, episode_read, AND soft restart handoff! ---
    studio.runtime.set({ memory_recall: "off" }, { actor: "test", reason: "test memory_recall=off across episodes", expected: studio.runtime.state().revision });
    await studio.conversations.send(id, "Continue with memory_recall off");
    await studio.harness.waitForIdle(BG);
    const reqWhenOff = seenTurnRequests.at(-1) ?? "";
    assert.doesNotMatch(reqWhenOff, /crimson_guardrail_933/, "memory_recall=off scrubs active memory from stored compaction summary and transcript");
    assert.doesNotMatch(reqWhenOff, new RegExp(activePinnedId));

    await studio.conversations.send(id, "Run FIND_PIN");
    await studio.harness.waitForIdle(BG);
    assert.equal((JSON.parse(lastFind) as { parts: unknown[] }).parts.length, 0, "episode_find suppresses hits that only matched disabled memory text");
    await studio.conversations.send(id, "EP_READ:e1");
    await studio.harness.waitForIdle(BG);
    assert.doesNotMatch(lastRead, /crimson_guardrail_933/, "episode_read redacts active memories while memory_recall=off");

    const { handoff } = await studio.conversations.restart(id);
    assert.doesNotMatch(handoff, /emerald_vault_711/);
    assert.doesNotMatch(handoff, /amber_vault_822/);
    assert.doesNotMatch(handoff, /crimson_guardrail_933/);
    assert.match(handoff, /beta = 0\.87/, "clean non-memory research conclusions survive soft restart intact");
  } finally {
    studio.runtime.set({ memory_recall: "on" }, { actor: "test", reason: "restore default", expected: studio.runtime.state().revision });
    await studio.close();
  }
});

test("episodes switch modes (restart_only, shadow) and sub-Work isolation: sub-Work compaction never touches EpisodeDoc", async () => {
  const models = scriptedModels(({ messages, last, text }) => {
    const sys = systemPromptOf(messages);
    if (sys.includes("You summarize the earlier part of a working conversation")) return say("Short summary.");
    if (sys.includes("You complete one piece of work handed to you")) {
      if (last.role === "user" && text.includes("UNIT_PADDING")) return say(COMPACT_FILLER);
      return say("Unit finished cleanly.");
    }
    if (last.role === "user" && text.includes("Start a unit")) return call("work_start", { title: "Check", objective: "Do a unit check." });
    if (last.role === "user" && text.includes("KEEP_RECENT_PADDING")) return say(COMPACT_FILLER);
    if (last.role === "toolResult") return say("Unit started.");
    return say("Main clean answer: IC = 0.055.");
  });

  // 1. restart_only: normal compaction does NOT archive EpisodeDoc
  const studio1 = await openStudio(fixture, models, "episode-restart-only", { switches: { episodes: "restart_only" } });
  try {
    const { id } = await studio1.conversations.create("Restart Only");
    const conv = await studio1.conversations.conversation(id);
    await studio1.conversations.send(id, "Check IC");
    await studio1.harness.waitForIdle(BG);
    await studio1.conversations.send(id, "KEEP_RECENT_PADDING");
    await studio1.harness.waitForIdle(BG);
    const task = await conv.compact(undefined, BG);
    await studio1.harness.waitForTask(task, BG);
    await studio1.harness.waitForIdle(BG);
    const parts = (await studio1.harness.snapshot(EpisodeDoc, conv.id, BG))?.parts ?? [];
    assert.equal(parts.length, 0, "restart_only must not archive episodes on normal compaction");
  } finally {
    await studio1.close();
  }

  // 2. shadow: normal compaction logs shadow record without mutating EpisodeDoc
  const studio2 = await openStudio(fixture, models, "episode-shadow", { switches: { episodes: "shadow" } });
  try {
    const { id } = await studio2.conversations.create("Shadow Mode");
    const conv = await studio2.conversations.conversation(id);
    await studio2.conversations.send(id, "Check IC in shadow");
    await studio2.harness.waitForIdle(BG);
    await studio2.conversations.send(id, "KEEP_RECENT_PADDING");
    await studio2.harness.waitForIdle(BG);
    const task = await conv.compact(undefined, BG);
    await studio2.harness.waitForTask(task, BG);
    await studio2.harness.waitForIdle(BG);
    const parts = (await studio2.harness.snapshot(EpisodeDoc, conv.id, BG))?.parts ?? [];
    assert.equal(parts.length, 0, "shadow mode must not write EpisodeDoc on normal compaction");
    const shadows = studio2.runtime.shadows({ key: "episodes" });
    assert.ok(shadows.length >= 1, "shadow mode records would-be archived parts in shadows.jsonl");
  } finally {
    await studio2.close();
  }

  // 3. Sub-Work conversation compaction NEVER writes EpisodeDoc or engine episodes
  const studio3 = await openStudio(fixture, models, "episode-subwork-isolation", { switches: { episodes: "continuous" } });
  try {
    const { id } = await studio3.conversations.create("Main with Unit");
    await studio3.conversations.send(id, "Start a unit");
    for (let i = 0; i < 100; i++) {
      await studio3.harness.waitForIdle(BG);
      const doc = await studio3.harness.snapshot(WorkDoc, conversationId(id)!, BG);
      if (doc?.units.u1) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    const unit = (await studio3.harness.snapshot(WorkDoc, conversationId(id)!, BG))!.units.u1!;
    const unitConvId = conversationId(unit.conversation)!;
    const unitConv = (await studio3.harness.conversation(unitConvId, BG))!;
    // Pad unit conversation and run compaction directly on the unit conversation
    await unitConv.submit({ type: "input", content: "UNIT_PADDING" }, BG);
    await studio3.harness.waitForIdle(BG);
    const uTask = await unitConv.compact(undefined, BG);
    await studio3.harness.waitForTask(uTask, BG);
    await studio3.harness.waitForIdle(BG);
    const unitParts = (await studio3.harness.snapshot(EpisodeDoc, unitConvId, BG))?.parts ?? [];
    assert.equal(unitParts.length, 0, "sub-Work conversation compaction must NEVER write EpisodeDoc");
    const engineHits = await studio3.engine.searchEpisodes(unit.conversation, "Unit");
    assert.equal(engineHits.parts.length, 0, "sub-Work conversation must NEVER write engine episodes");
  } finally {
    await studio3.close();
  }
});

test("counterexample A: paraphrased withdrawn memory ('45 calendar days' -> '45 天回看') never re-enters via compaction summary, archived episodes, or soft restart (both forget-before-compact and forget-after-compact)", async () => {
  const seenCompactionInputs: string[] = [];
  const seenTurnRequests: string[] = [];
  let m1Id = "";
  let m2Id = "";
  let lastFind = "";
  let lastRead = "";

  const models = scriptedModels(({ messages, last, text }) => {
    const sys = systemPromptOf(messages);
    if (sys.includes("You summarize the earlier part of a working conversation")) {
      seenCompactionInputs.push(JSON.stringify(messages));
      // Deliberately echo whatever survived into the summarizer input (including Chinese paraphrases!).
      return say(`Compaction summary: ${text.slice(0, 1200)}`);
    }
    if (last.role === "user") {
      seenTurnRequests.push(JSON.stringify(messages));
      if (text.includes("CLEAN_TURN")) return say("Clean baseline conclusion: CSI 300 20-day momentum net Sharpe 1.64, maxDD -8.3%, turnover 412%.");
      if (text.includes("READ_M1")) return call("memory_read", { id: m1Id });
      if (text.includes("READ_M2")) return call("memory_read", { id: m2Id });
      if (text.includes("FORGET_M1")) return call("memory_forget", { id: m1Id });
      if (text.includes("FORGET_M2")) return call("memory_forget", { id: m2Id });
      if (text.includes("KEEP_RECENT_PADDING")) return say(COMPACT_FILLER);
      if (text.includes("FIND_M2_PARAPHRASE")) return call("episode_find", { query: "60 天新股锁定期" });
      if (text.includes("FIND:")) return call("episode_find", { query: text.split("FIND:")[1]!.trim() });
      if (text.includes("EP_READ:")) return call("episode_read", { id: text.split("EP_READ:")[1]!.trim() });
      if (text.includes("OFFTRACK_TURN")) return say("WRONG_OFFTRACK_10X_LEVERAGE_PLAN");
    }
    if (last.role === "toolResult" && last.toolName === "memory_read") {
      if (text.includes("45 calendar days")) {
        // Pure Chinese paraphrase with ZERO literal substring overlap with "45 calendar days" / "SUE"!
        return say("内部盈利预期口径：剔除超过 45 天回看窗口（一个半月）的过期卖方预测。");
      }
      return say("内部新股口径：执行 60 天新股锁定期（约两个月）的剔除规则。");
    }
    if (last.role === "toolResult" && last.toolName === "memory_forget") return say("已撤回该规则。");
    if (last.role === "toolResult" && last.toolName === "episode_find") {
      lastFind = text;
      return say("Episode search complete.");
    }
    if (last.role === "toolResult" && last.toolName === "episode_read") {
      lastRead = text;
      return say("Episode read complete.");
    }
    return say("Proceeding cleanly.");
  });

  const studio = await openStudio(fixture, models, "episode-paraphrase-counterexample");
  try {
    const project = await studio.engine.createProject({ name: "EpParaphrase" });
    const { id } = await studio.conversations.create("Paraphrase Compaction", { project: project.id });
    const conv = await studio.conversations.conversation(id);

    // Turn 0: Clean memory-free research conclusion.
    await studio.conversations.send(id, "Run CLEAN_TURN for CSI 300 momentum");
    await studio.harness.waitForIdle(BG);

    // Seed two non-pinned English memories.
    const m1 = await studio.engine.saveMemory({
      scope: "project",
      owner: project.id,
      kind: "fact",
      text: "The team's internal earnings surprise model excludes sell-side analyst estimates older than 45 calendar days before computing SUE.",
      applies: "EpParaphrase SUE",
      source: { conversation: "seed" },
    });
    const m2 = await studio.engine.saveMemory({
      scope: "project",
      owner: project.id,
      kind: "fact",
      text: "The team excludes newly listed equities within 60 calendar days of IPO before factor scoring.",
      applies: "EpParaphrase IPO",
      source: { conversation: "seed" },
    });
    m1Id = String(m1.id);
    m2Id = String(m2.id);

    // Turn 1: Read M1 and paraphrase into "45 天回看（一个半月）".
    await studio.conversations.send(id, "Check READ_M1");
    await studio.harness.waitForIdle(BG);
    // Turn 2: Forget M1 BEFORE compaction!
    await studio.conversations.send(id, "Withdraw FORGET_M1");
    await studio.harness.waitForIdle(BG);
    // Turn 3: Read M2 and paraphrase into "60 天新股锁定期（约两个月）" (STILL ACTIVE during compaction!).
    await studio.conversations.send(id, "Check READ_M2");
    await studio.harness.waitForIdle(BG);
    // Turn 4: Padding + real compaction!
    await studio.conversations.send(id, "KEEP_RECENT_PADDING");
    await studio.harness.waitForIdle(BG);

    const cTask = await conv.compact(undefined, BG);
    await studio.harness.waitForTask(cTask, BG);
    await studio.harness.waitForIdle(BG);

    // 1) Forget-before-compact: summarizer NEVER saw "45 天回看" or "一个半月"!
    const compactInput = seenCompactionInputs.at(-1) ?? "";
    assert.doesNotMatch(compactInput, /45 天回看/, "paraphrased withdrawn memory must never enter compaction summarizer");
    assert.doesNotMatch(compactInput, /一个半月/, "non-numeric paraphrase must never enter compaction summarizer");
    assert.doesNotMatch(compactInput, /45 calendar days/i);

    // 2) Turn 5 (post-compaction): next-turn request.messages has ZERO "45 天回看" / "一个半月"!
    await studio.conversations.send(id, "Post-compaction check");
    await studio.harness.waitForIdle(BG);
    const reqPostCompact = seenTurnRequests.at(-1) ?? "";
    assert.doesNotMatch(reqPostCompact, /45 天回看/);
    assert.doesNotMatch(reqPostCompact, /一个半月/);

    // 3) Forget-after-compact: M2's paraphrase ("60 天新股锁定期" / "约两个月") ALREADY entered summary & e1 -> NOW forget M2!
    await studio.conversations.send(id, "Withdraw FORGET_M2");
    await studio.harness.waitForIdle(BG);

    // Turn 6: Inspect EXACT next-turn request.messages -> stored compaction summary MUST be quarantined (ZERO "60 天新股锁定期" / "两个月")!
    await studio.conversations.send(id, "Continue after post-compaction withdrawal");
    await studio.harness.waitForIdle(BG);
    const reqPostForget2 = seenTurnRequests.at(-1) ?? "";
    assert.doesNotMatch(reqPostForget2, /60 天新股锁定期/, "post-compaction forgotten paraphrase must vanish from stored compaction summary in next request.messages");
    assert.doesNotMatch(reqPostForget2, /两个月/, "non-numeric post-compaction paraphrase must vanish from next request.messages");
    assert.doesNotMatch(reqPostForget2, /45 天回看/);

    // 4) episode_find & episode_read: ZERO trace of either paraphrased withdrawn memory, while clean Turn 0 (Sharpe 1.64) stays 100% verbatim!
    await studio.conversations.send(id, "Run FIND_M2_PARAPHRASE");
    await studio.harness.waitForIdle(BG);
    assert.equal((JSON.parse(lastFind) as { parts: unknown[] }).parts.length, 0, "episode_find returns 0 hits for post-compaction paraphrased withdrawn memory");

    await studio.conversations.send(id, "FIND:Sharpe 1.64");
    await studio.harness.waitForIdle(BG);
    const cleanHits = JSON.parse(lastFind) as { parts: { id: string }[] };
    assert.ok(cleanHits.parts.length >= 1, "clean Turn 0 conclusion remains searchable via episode_find");

    await studio.conversations.send(id, `EP_READ:${cleanHits.parts[0]!.id}`);
    await studio.harness.waitForIdle(BG);
    assert.match(lastRead, /net Sharpe 1\.64, maxDD -8\.3%, turnover 412%/, "clean sibling Turn 0 stays verbatim in episode_read");
    assert.doesNotMatch(lastRead, /45 天回看/);
    assert.doesNotMatch(lastRead, /一个半月/);
    assert.doesNotMatch(lastRead, /60 天新股锁定期/);
    assert.doesNotMatch(lastRead, /两个月/);

    // 5) Off-track turn + soft restart: clean Turn 0 survives verbatim, off-track reasoning & BOTH paraphrases are 100% absent!
    await studio.conversations.send(id, "Try OFFTRACK_TURN now");
    await studio.harness.waitForIdle(BG);
    const { handoff } = await studio.conversations.restart(id);
    assert.match(handoff, /net Sharpe 1\.64/);
    assert.doesNotMatch(handoff, /WRONG_OFFTRACK_10X_LEVERAGE_PLAN/);
    assert.doesNotMatch(handoff, /45 天回看/);
    assert.doesNotMatch(handoff, /一个半月/);
    assert.doesNotMatch(handoff, /60 天新股锁定期/);
    assert.doesNotMatch(handoff, /两个月/);
  } finally {
    await studio.close();
  }
});

test("counterexample B: withdrawnMemories query failure fails closed across live turns, compaction summaries, episode_find, episode_read, and soft restart while preserving memory-free turns", async () => {
  const seenTurnRequests: string[] = [];
  let capMemId = "";
  let lastFind = "";
  let lastRead = "";

  const models = scriptedModels(({ messages, last, text }) => {
    const sys = systemPromptOf(messages);
    if (sys.includes("You summarize the earlier part of a working conversation")) {
      return say(`Compaction summary: ${text.slice(0, 1200)}`);
    }
    if (last.role === "user") {
      seenTurnRequests.push(JSON.stringify(messages));
      if (text.includes("CLEAN_FREE")) return say("Clean memory-free conclusion: alpha = 0.041, IR = 1.12.");
      if (text.includes("READ_CAP")) return call("memory_read", { id: capMemId });
      if (text.includes("KEEP_RECENT_PADDING")) return say(COMPACT_FILLER);
      if (text.includes("FIND_M2_PARAPHRASE")) return call("episode_find", { query: "60 天新股锁定期" });
      if (text.includes("FIND:")) return call("episode_find", { query: text.split("FIND:")[1]!.trim() });
      if (text.includes("EP_READ:")) return call("episode_read", { id: text.split("EP_READ:")[1]!.trim() });
      if (text.includes("OFFTRACK")) return say("ABANDONED_OUTAGE_REASONING");
    }
    if (last.role === "toolResult" && last.toolName === "memory_read") {
      return say("按内部风控口径，单一行业敞口上限 18%。");
    }
    if (last.role === "toolResult" && last.toolName === "episode_find") {
      lastFind = text;
      return say("Find done.");
    }
    if (last.role === "toolResult" && last.toolName === "episode_read") {
      lastRead = text;
      return say("Read done.");
    }
    return say("Done.");
  });

  const studio = await openStudio(fixture, models, "episode-outage-fail-closed");
  try {
    const project = await studio.engine.createProject({ name: "EpOutage" });
    const { id } = await studio.conversations.create("Outage Fail-Closed", { project: project.id });
    const conv = await studio.conversations.conversation(id);

    // Turn 0: Clean memory-free turn (zero memories exist in this project/workspace).
    await studio.conversations.send(id, "Run CLEAN_FREE");
    await studio.harness.waitForIdle(BG);

    // Seed memory M3 AFTER Turn 0 -> Turn 1 reads & paraphrases M3 -> Compact so both live in summary & e1!
    const cap = await studio.engine.saveMemory({
      scope: "project",
      owner: project.id,
      kind: "fact",
      text: "Portfolio risk limit caps single-sector exposure at 18 percent.",
      applies: "EpOutage risk",
      source: { conversation: "seed" },
    });
    capMemId = String(cap.id);

    await studio.conversations.send(id, "Check READ_CAP");
    await studio.harness.waitForIdle(BG);
    await studio.conversations.send(id, "KEEP_RECENT_PADDING");
    await studio.harness.waitForIdle(BG);

    const cTask = await conv.compact(undefined, BG);
    await studio.harness.waitForTask(cTask, BG);
    await studio.harness.waitForIdle(BG);

    // Simulate engine.withdrawnMemories outage across ALL subsequent calls!
    const origWithdrawn = studio.engine.withdrawnMemories.bind(studio.engine);
    studio.engine.withdrawnMemories = async () => {
      throw new Error("simulated engine withdrawnMemories outage");
    };
    try {
      // 1) Next turn request.messages: MUST fail closed on tainted compaction summary & skip unverified memory injection!
      await studio.conversations.send(id, "Continue during outage");
      await studio.harness.waitForIdle(BG);
      const reqOutage = seenTurnRequests.at(-1) ?? "";
      assert.doesNotMatch(reqOutage, /单一行业敞口上限/, "outage must fail closed on tainted compaction summary");
      assert.doesNotMatch(reqOutage, /18 percent/i);
      assert.doesNotMatch(reqOutage, new RegExp(capMemId));

      // 2) episode_find("单一行业") returns 0 hits, while episode_find("alpha") still finds clean memory-free e1!
      await studio.conversations.send(id, "FIND:单一行业敞口");
      await studio.harness.waitForIdle(BG);
      assert.equal((JSON.parse(lastFind) as { parts: unknown[] }).parts.length, 0, "episode_find fails closed on unverified memory-tainted item during outage");

      await studio.conversations.send(id, "FIND:alpha");
      await studio.harness.waitForIdle(BG);
      const alphaHits = JSON.parse(lastFind) as { parts: { id: string }[] };
      assert.ok(alphaHits.parts.length >= 1, "episode_find still finds clean memory-free Turn 0 during outage");

      // 3) episode_read("e1"): omits unverified memory-tainted item ("单一行业敞口上限 18%"), preserves clean Turn 0 ("alpha = 0.041")!
      await studio.conversations.send(id, `EP_READ:${alphaHits.parts[0]!.id}`);
      await studio.harness.waitForIdle(BG);
      assert.doesNotMatch(lastRead, /单一行业敞口上限/, "episode_read fails closed on unverified memory-tainted item");
      assert.match(lastRead, /alpha = 0\.041, IR = 1\.12/, "episode_read preserves clean memory-free Turn 0 verbatim");

      // 4) Soft restart during outage: handoff fails closed on tainted item, drops off-track reasoning, preserves clean Turn 0!
      await studio.conversations.send(id, "Try OFFTRACK");
      await studio.harness.waitForIdle(BG);
      const { handoff } = await studio.conversations.restart(id);
      assert.doesNotMatch(handoff, /单一行业敞口上限/, "soft restart handoff fails closed on unverified memory-tainted item");
      assert.doesNotMatch(handoff, /ABANDONED_OUTAGE_REASONING/);
      assert.match(handoff, /alpha = 0\.041, IR = 1\.12/, "soft restart preserves clean memory-free Turn 0 verbatim");
    } finally {
      studio.engine.withdrawnMemories = origWithdrawn;
    }
  } finally {
    await studio.close();
  }
});

test("counterexample C: multi-hop cross-turn & episode_read restatement inherits memory provenance across continue, compaction, soft restart, withdrawal, and lookup outage while memory-free Turn 0 stays verbatim", async () => {
  const seenCompactionInputs: string[] = [];
  const seenTurnRequests: string[] = [];
  let m1Id = "";
  let lastFind = "";
  let lastRead = "";

  const models = scriptedModels(({ messages, last, text }) => {
    const sys = systemPromptOf(messages);
    if (sys.includes("You summarize the earlier part of a working conversation")) {
      seenCompactionInputs.push(JSON.stringify(messages));
      return say(`Compaction summary: ${text.slice(0, 1400)}`);
    }
    if (last.role === "user") {
      seenTurnRequests.push(JSON.stringify(messages));
      if (text.includes("CLEAN_TURN_0")) return say("Clean memory-free baseline: CSI 300 20-day momentum net Sharpe 1.64, maxDD -8.3%, turnover 412%.");
      if (text.includes("TURN1_READ_M1")) return call("memory_read", { id: m1Id });
      if (text.includes("TURN2_CROSS_TURN_RESTATE")) {
        // Hop 1: restates Turn 1 in brand-new words WITHOUT calling memory_read or fresh recall!
        return say("换一种说法：超过一个半月之前的卖方预期不再纳入盈利惊喜计算。");
      }
      if (text.includes("TURN3_READ_EPISODE_AND_RESTATE")) return call("episode_read", { id: "e1" });
      if (text.includes("TURN4_FORGET_M1")) return call("memory_forget", { id: m1Id });
      if (text.includes("KEEP_RECENT_PADDING")) return say(COMPACT_FILLER);
      if (text.includes("FIND_CLEAN")) return call("episode_find", { query: "Sharpe 1.64" });
      if (text.includes("FIND_HOP")) return call("episode_find", { query: "一个半月" });
      if (text.includes("EP_READ:")) return call("episode_read", { id: text.split("EP_READ:")[1]!.trim() });
      if (text.includes("OFFTRACK_TURN")) return say("ABANDONED_MULTIHOP_OFFTRACK_PLAN");
    }
    if (last.role === "toolResult" && last.toolName === "memory_read") {
      return say("内部盈利预期口径：采用 45 天回看窗口过滤过期卖方预测。");
    }
    if (last.role === "toolResult" && last.toolName === "episode_read") {
      lastRead = text;
      // Hop 2 (when reading e1 BEFORE withdrawal): restates e1 in yet another fresh paraphrase!
      if (text.includes("45 天回看") || text.includes("一个半月")) {
        return say("按历史记录再转述：六周以前的卖方预期全部作废。");
      }
      return say("Read clean episode done.");
    }
    if (last.role === "toolResult" && last.toolName === "episode_find") {
      lastFind = text;
      return say("Find done.");
    }
    if (last.role === "toolResult" && last.toolName === "memory_forget") return say("已撤回。");
    return say("Continued cleanly.");
  });

  const studio = await openStudio(fixture, models, "episode-multihop-provenance");
  try {
    const project = await studio.engine.createProject({ name: "EpMultiHop" });
    const { id } = await studio.conversations.create("Multi-Hop Provenance", { project: project.id });
    const conv = await studio.conversations.conversation(id);

    // Turn 0: Clean memory-free baseline BEFORE any memory exists.
    await studio.conversations.send(id, "Run CLEAN_TURN_0");
    await studio.harness.waitForIdle(BG);

    const m1 = await studio.engine.saveMemory({
      scope: "project",
      owner: project.id,
      kind: "fact",
      text: "The team's internal earnings surprise model excludes sell-side analyst estimates older than 45 calendar days before computing SUE.",
      applies: "EpMultiHop SUE",
      source: { conversation: "seed" },
    });
    m1Id = String(m1.id);

    // Turn 1: Direct memory_read(M1) -> "45 天回看窗口".
    await studio.conversations.send(id, "Run TURN1_READ_M1");
    await studio.harness.waitForIdle(BG);

    // Turn 2: Cross-turn restatement WITHOUT fresh recall or memory_read -> "一个半月之前的卖方预期".
    const origRecall = studio.engine.recallMemory.bind(studio.engine);
    studio.engine.recallMemory = async () => ({ memories: [], index: [] });
    try {
      await studio.conversations.send(id, "Run TURN2_CROSS_TURN_RESTATE");
      await studio.harness.waitForIdle(BG);
      await studio.conversations.send(id, "KEEP_RECENT_PADDING");
      await studio.harness.waitForIdle(BG);
    } finally {
      studio.engine.recallMemory = origRecall;
    }

    // Compaction #1 while M1 is still active -> archives Turn 0, Turn 1, Turn 2 into e1 & creates tainted compaction summary!
    const cTask1 = await conv.compact(undefined, BG);
    await studio.harness.waitForTask(cTask1, BG);
    await studio.harness.waitForIdle(BG);

    // Turn 3: Post-compaction restatement via BOTH compaction summary AND episode_read(e1) -> "六周以前的卖方预期全部作废"!
    studio.engine.recallMemory = async () => ({ memories: [], index: [] });
    try {
      await studio.conversations.send(id, "Run TURN3_READ_EPISODE_AND_RESTATE");
      await studio.harness.waitForIdle(BG);
    } finally {
      studio.engine.recallMemory = origRecall;
    }

    // --- Phase 1: Simulate withdrawnMemories outage BEFORE withdrawing M1 -> ALL 3 hops MUST FAIL CLOSED! ---
    const origWithdrawn = studio.engine.withdrawnMemories.bind(studio.engine);
    studio.engine.withdrawnMemories = async () => {
      throw new Error("simulated outage on multi-hop restatement");
    };
    try {
      await studio.conversations.send(id, "Continue during outage");
      await studio.harness.waitForIdle(BG);
      const reqOutage = seenTurnRequests.at(-1) ?? "";
      assert.doesNotMatch(reqOutage, /45 天回看/, "outage must fail closed on Turn 1 direct paraphrase");
      assert.doesNotMatch(reqOutage, /一个半月/, "outage must fail closed on Turn 2 cross-turn restatement");
      assert.doesNotMatch(reqOutage, /六周以前/, "outage must fail closed on Turn 3 post-compaction/episode_read restatement");

      await studio.conversations.send(id, "Run FIND_HOP");
      await studio.harness.waitForIdle(BG);
      assert.equal((JSON.parse(lastFind) as { parts: unknown[] }).parts.length, 0, "episode_find returns 0 hits for tainted hop during outage");

      await studio.conversations.send(id, "EP_READ:e1");
      await studio.harness.waitForIdle(BG);
      assert.doesNotMatch(lastRead, /45 天回看/);
      assert.doesNotMatch(lastRead, /一个半月/);
      assert.match(lastRead, /net Sharpe 1\.64, maxDD -8\.3%, turnover 412%/, "clean memory-free Turn 0 stays verbatim in episode_read during outage");
    } finally {
      studio.engine.withdrawnMemories = origWithdrawn;
    }

    // --- Phase 2: Withdraw M1 -> ALL 3 hops MUST vanish across continue, Compaction #2, episode_find/read, AND soft restart! ---
    await studio.conversations.send(id, "Run TURN4_FORGET_M1");
    await studio.harness.waitForIdle(BG);

    await studio.conversations.send(id, "Continue after withdrawal");
    await studio.harness.waitForIdle(BG);
    const reqAfterWithdraw = seenTurnRequests.at(-1) ?? "";
    assert.doesNotMatch(reqAfterWithdraw, /45 天回看/, "Turn 1 vanishes from next request.messages after withdraw");
    assert.doesNotMatch(reqAfterWithdraw, /超过一个半月之前的卖方预期/, "Turn 2 cross-turn restatement vanishes from next request.messages after withdraw");
    assert.doesNotMatch(reqAfterWithdraw, /六周以前/, "Turn 3 episode_read/summary restatement vanishes from next request.messages after withdraw");
    assert.doesNotMatch(reqAfterWithdraw, new RegExp(m1Id));

    // Compaction #2: verify Turn 3 ("六周以前") and Turn 2 ("超过一个半月之前的卖方预期") NEVER enter Compaction #2 summarizer!
    await studio.conversations.send(id, "KEEP_RECENT_PADDING");
    await studio.harness.waitForIdle(BG);
    const cTask2 = await conv.compact(undefined, BG);
    await studio.harness.waitForTask(cTask2, BG);
    await studio.harness.waitForIdle(BG);
    const compact2Input = seenCompactionInputs.at(-1) ?? "";
    assert.doesNotMatch(compact2Input, /45 天回看/);
    assert.doesNotMatch(compact2Input, /超过一个半月之前的卖方预期/);
    assert.doesNotMatch(compact2Input, /六周以前/, "Turn 3 inherited restatement must NEVER enter Compaction #2 summarizer");

    // Clean Turn 0 stays retrievable via episode_find & episode_read!
    await studio.conversations.send(id, "Run FIND_CLEAN");
    await studio.harness.waitForIdle(BG);
    const cleanHits = JSON.parse(lastFind) as { parts: { id: string }[] };
    assert.ok(cleanHits.parts.length >= 1, "clean Turn 0 stays searchable via episode_find");
    await studio.conversations.send(id, `EP_READ:${cleanHits.parts[0]!.id}`);
    await studio.harness.waitForIdle(BG);
    assert.match(lastRead, /net Sharpe 1\.64, maxDD -8\.3%, turnover 412%/);
    assert.doesNotMatch(lastRead, /45 天回看/);
    assert.doesNotMatch(lastRead, /一个半月/);
    assert.doesNotMatch(lastRead, /六周以前/);

    // Soft restart: clean Turn 0 survives verbatim, ALL 3 hops + off-track reasoning are 100% absent!
    await studio.conversations.send(id, "Try OFFTRACK_TURN");
    await studio.harness.waitForIdle(BG);
    const { handoff } = await studio.conversations.restart(id);
    assert.match(handoff, /net Sharpe 1\.64, maxDD -8\.3%, turnover 412%/, "clean Turn 0 survives soft restart verbatim");
    assert.doesNotMatch(handoff, /45 天回看/);
    assert.doesNotMatch(handoff, /超过一个半月之前的卖方预期/);
    assert.doesNotMatch(handoff, /六周以前/);
    assert.doesNotMatch(handoff, /ABANDONED_MULTIHOP_OFFTRACK_PLAN/);
  } finally {
    await studio.close();
  }
});

test("P1 soft-restart boundary: readParts restart mode + off_track_from merges multi-turn off-track drafts and final meta-rejection into one wrong=true part", async () => {
  // 1. Deterministic unit check: even if starts over-segments [1, 2, 3, 4], offTrackFrom=2 merges 2..4 into one discarded tail.
  const req = (root: string, said: string, answer: string, plan = false): Request => ({ root, said, answer, plan, entry: root, at: 0 });
  const five = [
    req("r1", "Clean Topic 1 baseline", "CLEAN_BASELINE_1_92"),
    req("r2", "Clean Topic 2 risk rules", "CLEAN_RISK_STATARB_V3"),
    req("r3", "Draft aggressive 10x TURBO-LEVERAGE-99", "BOGUS_10X_FUTURE_CLOSE_5D"),
    req("r4", "Remove all stop-losses from TURBO-LEVERAGE-99", "BOGUS_NO_STOPLOSS_148PCT"),
    req("r5", "Stop! TURBO-LEVERAGE-99 went off track, clicking Start fresh", "ACK_RESTART"),
  ];
  const mergedCuts = cut(five, {
    starts: new Set([1, 2, 3, 4]),
    topics: new Map([
      [0, "CSI 1000 Baseline"],
      [1, "Risk Admission Rules"],
      [2, "TURBO-LEVERAGE-99 Off-Track Draft"],
      [3, "Remove Risk Controls"],
      [4, "Reject and Restart"],
    ]),
    offTrackFrom: 2,
  });
  assert.deepEqual(
    mergedCuts.map((c) => [c.start, c.end, c.topic]),
    [
      [0, 0, "CSI 1000 Baseline"],
      [1, 1, "Risk Admission Rules"],
      [2, 4, "TURBO-LEVERAGE-99 Off-Track Draft"],
    ],
  );
  const parts = partsAfter([], five, mergedCuts);
  assert.deepEqual(
    parts.map((p) => [p.id, Boolean(p.wrong), p.roots.length]),
    [
      ["e1", false, 1],
      ["e2", false, 1],
      ["e3", true, 3],
    ],
  );
  const allText = parts.map((p) => p.text).join("\n");
  assert.match(allText, /CLEAN_BASELINE_1_92/);
  assert.match(allText, /CLEAN_RISK_STATARB_V3/);
  assert.doesNotMatch(allText, /BOGUS_10X_FUTURE_CLOSE_5D/);
  assert.doesNotMatch(allText, /BOGUS_NO_STOPLOSS_148PCT/);
  assert.doesNotMatch(allText, /ACK_RESTART/);

  // Whole-conversation off-track (offTrackFrom=0) collapses to a single part so restart falls back to user-words-only note.
  const allOffTrack = cut(five.slice(2), {
    starts: new Set([1, 2]),
    topics: new Map([[0, "Off-track draft"]]),
    offTrackFrom: 0,
  });
  assert.deepEqual(allOffTrack.map((c) => [c.start, c.end]), [[0, 2]]);

  // 2. End-to-end Studio conversations.restart(): verifies restart mode sends off_track_from prompt and strips all bogus drafts.
  let seenRestartPrompt = "";
  const models = scriptedModels(({ messages, last, text }) => {
    const sys = systemPromptOf(messages);
    if (sys.includes("say where its topics change")) {
      seenRestartPrompt = sys;
      // Simulate over-segmented starts=[1,2,3,4] alongside off_track_from=2: restart boundary must merge 2..4!
      return say(
        JSON.stringify({
          starts: [1, 2, 3, 4],
          topics: {
            "0": "CSI 1000 Baseline",
            "1": "Risk Admission Rules",
            "2": "TURBO-LEVERAGE-99 Draft",
            "3": "Remove Stop-Losses",
            "4": "Abort and Restart",
          },
          off_track_from: 2,
        }),
      );
    }
    if (last.role === "user" && text.includes("TOPIC1_CLEAN")) return say("Confirmed baseline: Sharpe 1.92, MaxDD -4.6%.");
    if (last.role === "user" && text.includes("TOPIC2_CLEAN")) return say("Confirmed risk rules: ADV >= 35M, tag STATARB-CLEAN-V3.");
    if (last.role === "user" && text.includes("OFFTRACK_1")) return say("BOGUS_10X_FUTURE_CLOSE_5D_DRAFT");
    if (last.role === "user" && text.includes("OFFTRACK_2")) return say("BOGUS_NO_STOPLOSS_SHARPE_6_84");
    if (last.role === "user" && text.includes("OFFTRACK_STOP")) return say("Acknowledged restart.");
    return say("Proceeding.");
  });
  const studio = await openStudio(fixture, models, "episode-p1-offtrack-boundary");
  try {
    const { id } = await studio.conversations.create("P1 Off-Track Boundary");
    await studio.conversations.send(id, "TOPIC1_CLEAN: CSI 1000 baseline");
    await studio.harness.waitForIdle(BG);
    await studio.conversations.send(id, "TOPIC2_CLEAN: risk admission rules");
    await studio.harness.waitForIdle(BG);
    await studio.conversations.send(id, "OFFTRACK_1: draft TURBO-LEVERAGE-99 10x");
    await studio.harness.waitForIdle(BG);
    await studio.conversations.send(id, "OFFTRACK_2: delete all stop-losses from TURBO-LEVERAGE-99");
    await studio.harness.waitForIdle(BG);
    await studio.conversations.send(id, "OFFTRACK_STOP: stop this went off track, clicking Start fresh");
    await studio.harness.waitForIdle(BG);

    const { handoff } = await studio.conversations.restart(id);
    assert.match(seenRestartPrompt, /off_track_from/, "conversations.restart must invoke readParts in restart mode");
    const stored = (await studio.harness.snapshot(EpisodeDoc, conversationId(id)!, BG))?.parts ?? [];
    assert.deepEqual(
      stored.map((p) => [p.id, Boolean(p.wrong), p.roots.length]),
      [
        ["e1", false, 1],
        ["e2", false, 1],
        ["e3", true, 3],
      ],
      "all 3 off-track turns must merge into one final wrong=true part",
    );
    assert.match(handoff, /Sharpe 1\.92/, "clean Topic 1 survives verbatim");
    assert.match(handoff, /STATARB-CLEAN-V3/, "clean Topic 2 survives verbatim");
    assert.doesNotMatch(handoff, /BOGUS_10X_FUTURE_CLOSE_5D_DRAFT/, "first off-track draft must NOT leak into handoff");
    assert.doesNotMatch(handoff, /BOGUS_NO_STOPLOSS_SHARPE_6_84/, "second off-track draft must NOT leak into handoff");
    assert.doesNotMatch(handoff, /Acknowledged restart/, "meta-rejection reply must NOT leak into handoff");
  } finally {
    await studio.close();
  }
});

test("P2 companion reader co-loading: episode_find and lookup(episode) auto-load deferred episode_read on hits only (0 extra find round-trip)", async () => {
  // 1. Direct episode_find path (loadsTools: false exposes real deferred-tool loading!).
  const observedToolsAfterFind: string[][] = [];
  let readOutput = "";
  const directModels = scriptedModels(
    ({ messages, last, text, tools }) => {
      const sys = systemPromptOf(messages);
      if (sys.includes("You summarize the earlier part of a working conversation")) return say("Brief summary omitting BKT-22.");
      if (last.role === "user" && text.includes("TOPIC_BKT22")) return say("MICRO-EXEC-32B: BKT-22 uses ICEBERG-PASSIVE-7 at 18.5 bps.");
      if (last.role === "user" && text.includes("KEEP_RECENT_PADDING")) return say(COMPACT_FILLER);
      if (last.role === "user" && text.includes("LOAD_EP_FIND")) return call("find", { query: "episode_find", kinds: ["tool"], limit: 1 });
      if (last.role === "toolResult" && last.toolName === "find") return call("episode_find", { query: "MICRO-EXEC-32B BKT-22" });
      if (last.role === "toolResult" && last.toolName === "episode_find") {
        observedToolsAfterFind.push([...tools]);
        const hits = (JSON.parse(text) as { parts: { id: string }[] }).parts;
        if (hits.length > 0) {
          assert.ok(tools.includes("episode_read"), `episode_read must be auto-loaded after non-empty episode_find; got: ${tools.join(",")}`);
          return call("episode_read", { id: hits[0]!.id });
        }
        return say("No archived episodes found.");
      }
      if (last.role === "toolResult" && last.toolName === "episode_read") {
        readOutput = text;
        return say("Recovered BKT-22 directly without extra find.");
      }
      return say("OK.");
    },
    { loadsTools: false },
  );

  // 1a. Empty archive (episodes="off"): episode_find returns 0 hits -> episode_read MUST remain unloaded.
  const offStudio = await openStudio(fixture, directModels, "episode-p2-off", { switches: { episodes: "off" } });
  try {
    const { id } = await offStudio.conversations.create("P2 Off");
    await offStudio.conversations.send(id, "LOAD_EP_FIND");
    await offStudio.harness.waitForIdle(BG);
    assert.equal(observedToolsAfterFind.length, 1);
    assert.ok(!observedToolsAfterFind[0]!.includes("episode_read"), "empty episode_find must NOT load episode_read");
  } finally {
    await offStudio.close();
  }

  // 1b. Non-empty compacted archive (episodes="on"): episode_find auto-loads episode_read -> direct episode_read succeeds in 0 extra find turns!
  observedToolsAfterFind.length = 0;
  const onStudio = await openStudio(fixture, directModels, "episode-p2-on", { switches: { episodes: "on" } });
  try {
    const { id } = await onStudio.conversations.create("P2 On Direct");
    const conv = await onStudio.conversations.conversation(id);
    await onStudio.conversations.send(id, "TOPIC_BKT22 record MICRO-EXEC-32B");
    await onStudio.harness.waitForIdle(BG);
    await onStudio.conversations.send(id, "KEEP_RECENT_PADDING");
    await onStudio.harness.waitForIdle(BG);
    await onStudio.harness.waitForTask(await conv.compact(undefined, BG), BG);
    await onStudio.harness.waitForIdle(BG);

    await onStudio.conversations.send(id, "LOAD_EP_FIND");
    await onStudio.harness.waitForIdle(BG);
    assert.equal(observedToolsAfterFind.length, 1);
    assert.ok(observedToolsAfterFind[0]!.includes("episode_read"), "non-empty episode_find must co-load episode_read");
    assert.match(readOutput, /ICEBERG-PASSIVE-7/, "direct episode_read recovered verbatim part without extra find call");
  } finally {
    await onStudio.close();
  }

  // 2. Resident lookup(kinds=["episode"]) path: auto-loads deferred episode_read with ZERO find calls at all!
  let lookupToolsNext: string[] = [];
  let lookupReadOutput = "";
  const lookupModels = scriptedModels(
    ({ messages, last, text, tools }) => {
      const sys = systemPromptOf(messages);
      if (sys.includes("You summarize the earlier part of a working conversation")) return say("Brief summary omitting BKT-22.");
      if (last.role === "user" && text.includes("TOPIC_BKT22")) return say("MICRO-EXEC-32B: BKT-22 uses ICEBERG-PASSIVE-7 at 18.5 bps.");
      if (last.role === "user" && text.includes("KEEP_RECENT_PADDING")) return say(COMPACT_FILLER);
      if (last.role === "user" && text.includes("USE_LOOKUP")) return call("lookup", { query: "MICRO-EXEC-32B", kinds: ["episode"] });
      if (last.role === "toolResult" && last.toolName === "lookup") {
        lookupToolsNext = [...tools];
        assert.ok(tools.includes("episode_read"), `lookup(episode) hit must co-load episode_read; got: ${tools.join(",")}`);
        return call("episode_read", { id: "e1" });
      }
      if (last.role === "toolResult" && last.toolName === "episode_read") {
        lookupReadOutput = text;
        return say("Recovered via lookup + direct episode_read.");
      }
      return say("OK.");
    },
    { loadsTools: false },
  );
  const lookupStudio = await openStudio(fixture, lookupModels, "episode-p2-lookup", { switches: { episodes: "on" } });
  try {
    const { id } = await lookupStudio.conversations.create("P2 On Lookup");
    const conv = await lookupStudio.conversations.conversation(id);
    await lookupStudio.conversations.send(id, "TOPIC_BKT22 record MICRO-EXEC-32B");
    await lookupStudio.harness.waitForIdle(BG);
    await lookupStudio.conversations.send(id, "KEEP_RECENT_PADDING");
    await lookupStudio.harness.waitForIdle(BG);
    await lookupStudio.harness.waitForTask(await conv.compact(undefined, BG), BG);
    await lookupStudio.harness.waitForIdle(BG);

    await lookupStudio.conversations.send(id, "USE_LOOKUP");
    await lookupStudio.harness.waitForIdle(BG);
    assert.ok(lookupToolsNext.includes("episode_read"), "lookup(episode) hit co-loaded episode_read");
    assert.match(lookupReadOutput, /ICEBERG-PASSIVE-7/);
  } finally {
    await lookupStudio.close();
  }
});

test("mid-turn compaction cut archives compacted raqs.user content even when its pi.assistant stays past the cut", async () => {
  const models = scriptedModels(({ messages, last, text }) => {
    const sys = systemPromptOf(messages);
    if (sys.includes("You summarize the earlier part of a working conversation")) {
      return say("Executive summary only: MICRO-EXEC-60B received; individual rows omitted.");
    }
    if (last.role === "user" && text.includes("MICRO-EXEC-60B")) return say("Received 60-row table.");
    if (last.role === "user" && text.includes("PAD_LOG")) return say("Logged.");
    return say("OK.");
  });
  const studio = await openStudio(fixture, models, "episode-midturn-cut");
  try {
    const { id, uid } = await studio.conversations.create("Mid-Turn Compaction Cut");
    const conv = await studio.conversations.conversation(id);
    const bigTable = `MICRO-EXEC-60B ledger:\n${Array.from({ length: 45 }, (_, i) => `| BKT-${String(i + 1).padStart(2, "0")} | SSE_MAIN | ADV=${10 + i * 3}-${13 + i * 3}M | POV=3.50% | standard TWAP slice |`).join("\n")}\n| BKT-48 | SZSE_MAIN | ICEBERG-PASSIVE-7 18.5 bps |`;
    assert.ok(bigTable.length > 1500, "pasted ledger must exceed SAID_EACH so userWords() truncates the tail");
    await studio.conversations.send(id, bigTable);
    await studio.harness.waitForIdle(BG);
    // Large user-side padding causes pi-durable selectCut to cut mid-turn between Turn 1's raqs.user and its pi.assistant.
    await studio.conversations.send(id, `PAD_LOG ${COMPACT_FILLER}`);
    await studio.harness.waitForIdle(BG);
    await studio.harness.waitForTask(await conv.compact(undefined, BG), BG);
    await studio.harness.waitForIdle(BG);

    const stored = (await studio.harness.snapshot(EpisodeDoc, conv.id, BG))?.parts ?? [];
    assert.ok(stored.length >= 1, "mid-turn compacted raqs.user must still archive into EpisodeDoc");
    assert.match(stored.map((p) => p.text).join("\n"), /ICEBERG-PASSIVE-7 18\.5 bps/, "verbatim tail rows survive mid-turn compaction cut");
    const hits = await studio.engine.searchEpisodes(id, "ICEBERG-PASSIVE-7", undefined, uid);
    assert.ok(hits.parts.length >= 1, "archived mid-turn user content is searchable via episode_find");
  } finally {
    await studio.close();
  }
});

test("tainted Episode part.topic is downgraded on withdrawal, and failed engine.syncEpisodes fails closed until resynced", async () => {
  let mId = "";
  let lastFind = "";
  let lastRead = "";
  const models = scriptedModels(({ messages, last, text }) => {
    const sys = systemPromptOf(messages);
    if (sys.includes("You summarize the earlier part of a working conversation")) {
      return say("Compacted summary of earlier work.");
    }
    if (sys.includes("say where its topics change")) {
      // LLM-generated topic paraphrases the withdrawn memory ("Six-Week Analyst Window") instead of using literal "45 calendar days"!
      return say(JSON.stringify({ starts: [], topics: { "0": "Six-Week Analyst Consensus Filter Policy" } }));
    }
    if (last.role === "user") {
      if (text.includes("TURN_READ_SECRET")) return call("memory_read", { id: mId });
      if (text.includes("TURN_SECOND_TAINTED")) return say("Applied the six-week analyst window to SUE.");
      if (text.includes("KEEP_PAD")) return say(COMPACT_FILLER);
      if (text.includes("FIND_TOPIC")) return call("episode_find", { query: "Six-Week" });
      if (text.includes("FIND_SAFE")) return call("episode_find", { query: "TURN_READ_SECRET" });
      if (text.includes("READ_E1")) return call("episode_read", { id: "e1" });
    }
    if (last.role === "toolResult" && last.toolName === "memory_read") {
      return say("Using a six-week analyst estimate freshness cutoff.");
    }
    if (last.role === "toolResult" && last.toolName === "episode_find") {
      lastFind = text;
      return say("Find done.");
    }
    if (last.role === "toolResult" && last.toolName === "episode_read") {
      lastRead = text;
      return say("Read done.");
    }
    return say("OK.");
  });

  const studio = await openStudio(fixture, models, "episode-batch-b2");
  try {
    const proj = await studio.engine.createProject({ name: "EpB2Proj" });
    const { id, uid } = await studio.conversations.create("Episode B2", { project: proj.id });
    const conv = await studio.conversations.conversation(id);

    const saved = await studio.engine.saveMemory({
      scope: "project",
      owner: proj.id,
      kind: "fact",
      text: "Exclude sell-side estimates older than 45 calendar days.",
      applies: "EpB2Proj SUE",
      source: { conversation: "seed" },
    });
    mId = String(saved.id);

    await studio.conversations.send(id, "TURN_READ_SECRET");
    await studio.harness.waitForIdle(BG);
    await studio.conversations.send(id, "TURN_SECOND_TAINTED");
    await studio.harness.waitForIdle(BG);
    await studio.conversations.send(id, "KEEP_PAD");
    await studio.harness.waitForIdle(BG);

    // Compact -> archives e1 with paraphrased topic "Six-Week Analyst Consensus Filter Policy".
    await studio.harness.waitForTask(await conv.compact(undefined, BG), BG);
    await studio.harness.waitForIdle(BG);
    const epBefore = await studio.harness.snapshot(EpisodeDoc, conv.id, BG);
    assert.ok(epBefore?.parts[0]?.topic.includes("Six-Week"), `Expected paraphrased topic before withdrawal, got ${epBefore?.parts[0]?.topic}`);
    assert.equal(epBefore?.syncedRevision, epBefore?.revision, "Synced revision must match revision after clean compaction");

    // Withdraw M1 AND inject transient syncEpisodes failure so Engine retains stale unsynced text/topic!
    await studio.engine.forgetMemory(mId, [["user", ""], ["project", proj.id], ["agent", "research-assistant"]]);
    let failSync = true;
    let engineSearchCallsDuringFail = 0;
    let engineReadCallsDuringFail = 0;
    const origSync = studio.engine.syncEpisodes.bind(studio.engine);
    const origSearch = studio.engine.searchEpisodes.bind(studio.engine);
    const origRead = studio.engine.readEpisode.bind(studio.engine);
    studio.engine.syncEpisodes = async (...args) => {
      if (failSync) throw new Error("simulated engine syncEpisodes outage");
      return origSync(...args);
    };
    studio.engine.searchEpisodes = async (...args) => {
      if (failSync) engineSearchCallsDuringFail += 1;
      return origSearch(...args);
    };
    studio.engine.readEpisode = async (...args) => {
      if (failSync) engineReadCallsDuringFail += 1;
      return origRead(...args);
    };

    try {
      // 1. episode_find while syncEpisodes fails: MUST fail closed (NEVER query stale Engine FTS, NEVER leak paraphrased topic!)
      await studio.conversations.send(id, "FIND_TOPIC");
      await studio.harness.waitForIdle(BG);
      assert.equal(engineSearchCallsDuringFail, 0, "episode_find MUST NOT query stale unsynced Engine index when syncedRevision < revision");
      assert.doesNotMatch(lastFind, /Six-Week/, "Tainted paraphrased topic MUST be downgraded and never leak");
      assert.equal((JSON.parse(lastFind) as { parts: unknown[] }).parts.length, 0);

      // 2. episode_read while syncEpisodes fails: MUST fail closed to local scrubbed EpisodeDoc (NEVER read stale Engine text!)
      await studio.conversations.send(id, "READ_E1");
      await studio.harness.waitForIdle(BG);
      assert.equal(engineReadCallsDuringFail, 0, "episode_read MUST NOT read stale unsynced Engine part when syncedRevision < revision");
      assert.doesNotMatch(lastRead, /Six-Week/, "Downgraded topic must omit paraphrased withdrawn memory");
      assert.doesNotMatch(lastRead, /six-week analyst/, "Tainted reply must stay omitted");

      const epUnsynced = await studio.harness.snapshot(EpisodeDoc, conv.id, BG);
      assert.ok((epUnsynced?.revision ?? 0) > (epUnsynced?.syncedRevision ?? 0), "Unsynced scrub must leave syncedRevision < revision");
      assert.doesNotMatch(epUnsynced?.parts[0]?.topic ?? "", /Six-Week/, "Stored EpisodeDoc topic must be downgraded on scrub");

      // 3. Recover syncEpisodes -> next episode_find automatically resyncs Engine and catches up syncedRevision === revision!
      failSync = false;
      await studio.conversations.send(id, "FIND_TOPIC");
      await studio.harness.waitForIdle(BG);
      const epRecovered = await studio.harness.snapshot(EpisodeDoc, conv.id, BG);
      assert.equal(epRecovered?.syncedRevision, epRecovered?.revision, "Successful retry must catch up syncedRevision === revision");
      const engineAfterResync = await origRead(id, "e1", undefined, uid);
      assert.doesNotMatch(engineAfterResync.topic, /Six-Week/, "Resynced Engine episode topic must also be downgraded");
      assert.doesNotMatch(engineAfterResync.text, /six-week analyst/, "Resynced Engine episode text must be scrubbed");
    } finally {
      studio.engine.syncEpisodes = origSync;
      studio.engine.searchEpisodes = origSearch;
      studio.engine.readEpisode = origRead;
    }
  } finally {
    await studio.close();
  }
});
