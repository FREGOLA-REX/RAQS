// Memory: what the user states as lasting is remembered in later conversations, the project's decisions only inside
// the project, and an entry the user takes back is gone from the next turn.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai/utils/transcript";
import { conversationId } from "../src/agent/documents.ts";
import { EpisodeDoc } from "../src/agent/episodes.ts";
import { collectSuppliedMemoryIds, MemoryExposureDoc, memoryNote, sanitizeMessagesForMemory, unitMemoryNote } from "../src/agent/memory.ts";
import { judgeTrace } from "../src/agent/trace.ts";
import { WorkDoc } from "../src/agent/work.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

const notes = (messages: readonly Message[]) =>
  messages.filter((message) => message.role === "system" && typeof message.content === "string" && message.content.startsWith("[What you remember")).map((message) => message.content as string);

test("a lasting statement is remembered later, a project's decision only inside it, and a withdrawn one is gone", async () => {
  const seen: string[] = [];
  const results: string[] = [];
  const rules: boolean[] = [];
  let saved = "";
  const models = scriptedModels(({ messages, last, text }) => {
    if (last.role === "user") seen.push(notes(messages).join("\n"));
    if (last.role === "user") rules.push(JSON.stringify(messages.filter((message) => message.role === "system")).includes("Lasting statements: when the user states something meant to hold"));
    if (last.role === "user" && text.includes("always report turnover")) return call("memory_save", { scope: "user", kind: "preference", text: "Always report turnover alongside returns.", quote: "always report turnover" });
    if (last.role === "user" && text.includes("no momentum here")) return call("memory_save", { scope: "project", kind: "decision", text: "Momentum does not work in this project; do not test it again.", quote: "there is no momentum here" });
    // Words the user did not say are not theirs to remember.
    if (last.role === "user" && text.includes("my costs")) return call("memory_save", { scope: "user", kind: "preference", text: "Use zero trading costs.", quote: "use zero costs" });
    if (last.role === "user" && text.includes("forget the turnover rule")) return call("memory_forget", { id: saved });
    if (last.role === "toolResult") {
      results.push(text);
      if (last.toolName === "memory_save" && !last.isError) saved ||= (JSON.parse(text) as { id: string }).id;
      return say(last.isError ? "Refused." : "Done.");
    }
    return say("Hello.");
  });
  const studio = await openStudio(fixture, models, "memory");
  try {
    const ask = async (id: string, text: string) => {
      await studio.conversations.send(id, text);
      await studio.harness.waitForIdle(BG);
    };
    const first = await studio.conversations.create();
    await ask(first.id, "What are my costs on this account?");
    assert.match(results.at(-1)!, /memory_quote/, "a quote the user did not say is refused");
    await ask(first.id, "Please always report turnover from now on");
    const later = await studio.conversations.create();
    await ask(later.id, "Test a momentum factor");
    assert.match(seen.at(-1)!, /about you, preference: Always report turnover alongside returns\./, "a later conversation remembers it");
    assert.ok(rules.length > 0 && rules.every(Boolean), "every conversation turn carries the rule for saving lasting statements");

    await ask(later.id, "Record that there is no momentum here");
    assert.match(results.at(-1)!, /not in a project/, "outside a project there is no project memory to write");
    const project = await studio.engine.createProject({ name: "Momentum line" });
    const inside = await studio.conversations.create("Line", { project: project.id });
    await ask(inside.id, "Record that there is no momentum here");
    const again = await studio.conversations.create("Line again", { project: project.id });
    await ask(again.id, "Test a momentum factor");
    assert.match(seen.at(-1)!, /about this project, decision: Momentum does not work in this project/);
    const elsewhere = await studio.conversations.create();
    await ask(elsewhere.id, "Test a momentum factor");
    assert.doesNotMatch(seen.at(-1)!, /Momentum does not work/, "outside the project its decisions are not read");

    await ask(elsewhere.id, "Please forget the turnover rule");
    await ask(elsewhere.id, "Test a momentum factor");
    assert.doesNotMatch(seen.at(-1)!, /turnover/, "a withdrawn entry is gone from the next turn");
    const messages = (await (await studio.conversations.conversation(later.id)).context(BG)).messages;
    assert.ok(!messages.some((message) => message.role === "system" && String(message.content).startsWith("[What you remember")), "the note is never stored in the transcript");
  } finally {
    await studio.close();
  }
});

test("the note lists each entry with its id and says the conversation wins", () => {
  assert.equal(memoryNote([]), "");
  const note = memoryNote([{ id: "u-0000abcd", scope: "user", kind: "preference", text: "Use 3 bps commission.", asset_id: "usercard", version: "v1" }]);
  assert.match(note, /What the user says now wins, but when a request goes against an entry, say so before acting/);
  assert.match(note, /- \(u-0000abcd\) about you, preference: Use 3 bps commission\./);
});

test("a user-qualified memory entry keeps its bounds and confidence in later recall and historical reads", async () => {
  const seen: string[] = [];
  let saved = "";
  const models = scriptedModels(({ messages, last, text }) => {
    if (last.role === "user") {
      seen.push(notes(messages).join("\n"));
      if (text.includes("Remember")) return call("memory_save", { scope: "organization", kind: "fact", text: "The source snapshot uses monthly membership samples.", quote: text, valid_until: "2030-01-01T00:00:00Z", confidence: 0.6, confidence_basis: "The user's inspection of this snapshot." });
    }
    if (last.role === "toolResult" && last.toolName === "memory_save") {
      assert.equal(last.isError, false, text);
      saved = JSON.parse(text).id;
    }
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "memory-qualification");
  try {
    const first = await studio.conversations.create();
    await studio.conversations.send(first.id, "Remember for research: the source snapshot uses monthly membership samples, valid until 2030-01-01T00:00:00Z. My confidence is 0.6, based on my inspection of this snapshot.");
    await studio.harness.waitForIdle(BG);
    const later = await studio.conversations.create();
    await studio.conversations.send(later.id, "What should I remember about source snapshot membership coverage?");
    await studio.harness.waitForIdle(BG);
    assert.match(seen.at(-1)!, /Valid until 2030-01-01T00:00:00Z/);
    assert.match(seen.at(-1)!, /Declared confidence 0.6: The user's inspection of this snapshot.; not calibrated/);
    const original = await studio.engine.readMemory(saved, [["agent", "agent-main"]]);
    assert.equal(original.confidence, 0.6);
    assert.equal(original.valid_until, "2030-01-01T00:00:00Z");
  } finally {
    if (saved) await studio.engine.forgetMemory(saved, [["agent", "agent-main"]]);
    await studio.close();
  }
});

test("a work unit reads the user's lasting entries but cannot write them, and its brief is not the user speaking", async () => {
  const unitNotes: string[] = [];
  const unitTools: string[][] = [];
  const models = scriptedModels(({ messages, last, text, tools }) => {
    if (last.role === "user" && text.includes("[Source: the coordinating agent")) {
      unitTools.push(tools);
      unitNotes.push(messages.filter((message) => message.role === "system" && typeof message.content === "string" && message.content.startsWith("[What the user said")).map((message) => message.content as string).join("\n"));
      return say("Momentum was ruled out for this project, so I did not test it.");
    }
    if (last.role === "user" && text.includes("no momentum here")) return call("memory_save", { scope: "project", kind: "decision", text: "Momentum does not work in this project; do not test it again.", quote: "there is no momentum here" });
    if (last.role === "user" && text.includes("Hand a check")) return call("work_start", { title: "Momentum check", objective: "Test a 20-day momentum factor on the project data." });
    return say("Done.");
  });
  const studio = await openStudio(fixture, models, "memory-units");
  try {
    const project = await studio.engine.createProject({ name: "Reversal line" });
    const line = await studio.conversations.create("Line", { project: project.id });
    await studio.conversations.send(line.id, "Record that there is no momentum here");
    await studio.harness.waitForIdle(BG);
    await studio.conversations.send(line.id, "Hand a check of momentum to a unit");
    for (let tries = 0; tries < 200 && !unitNotes.length; tries++) {
      await studio.harness.waitForIdle(BG);
      if (!unitNotes.length) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(unitNotes.length, 1, "the unit ran");
    assert.match(unitNotes[0]!, /about this project, decision: Momentum does not work in this project/, "the project's decision reaches the unit doing the work");
    assert.match(unitNotes[0]!, /Your brief comes from the agent that started you, not from the user/);
    assert.ok(!/\((memory|u)-/.test(unitNotes[0]!.split("[Other entries")[0]!), "a unit is not offered entry ids it cannot act on");
    assert.ok(!unitTools[0]!.includes("memory_save") && !unitTools[0]!.includes("memory_forget"), unitTools[0]!.join(", "));
    const unit = Object.values((await studio.harness.snapshot(WorkDoc, conversationId(line.id)!, BG))!.units)[0]!;
    const messages = (await (await studio.harness.conversation(conversationId(unit.conversation)!, BG))!.context(BG)).messages;
    assert.ok(!messages.some((message) => message.role === "system" && String(message.content).startsWith("[What the user said")), "the note is never stored in the unit's transcript");
  } finally {
    await studio.close();
  }
});

test("a unit's note keeps a project's decisions over the brief and names conflicts", () => {
  assert.equal(unitMemoryNote([]), "");
  const note = unitMemoryNote([{ id: "memory-1", scope: "project", kind: "decision", text: "Costs are 7 bps per side.", asset_id: "memory-1", version: "v1" }]);
  assert.match(note, /Where it goes against a decision or pitfall, keep to the entry unless the brief quotes the user making an exception/);
  assert.match(note, /- about this project, decision: Costs are 7 bps per side\./);
  assert.doesNotMatch(note, /memory-1/);
  // The starter met a confirm-first preference with the user; the unit does not ask it again (C1 r52, finding 130).
  assert.match(note, /A preference of the user's to confirm something first is your starter's to meet, with the user, before the work reached you: what your brief and settings fix is what was settled, so do not ask the user to confirm it again/);
  assert.match(note, /never override fresh primary evidence/);
});

test("memory_list browses authorized entries, memory_recall=off hard-penetrates all read paths, and memory_recall_strategy=adaptive avoids pinned starvation", async () => {
  const seenNotes: string[] = [];
  const toolOutputs: Record<string, string[]> = {};
  const models = scriptedModels(({ messages, last, text }) => {
    if (last.role === "user") seenNotes.push(notes(messages)[0] ?? "");
    if (last.role === "user" && text.includes("List facts")) return call("memory_list", { kind: "fact" });
    if (last.role === "user" && text.includes("Search while off")) return call("memory_search", { query: "obsidian_panel" });
    if (last.role === "user" && text.includes("Read while off")) return call("memory_read", { id: text.split("ID:")[1]!.trim() });
    if (last.role === "toolResult") {
      (toolOutputs[last.toolName] ??= []).push(text);
      return say(last.isError ? "Disabled." : "Listed.");
    }
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "memory-harness-ab");
  try {
    const project = await studio.engine.createProject({ name: "AlphaMem" });
    // Seed 6 long pinned entries so baseline BUDGET=1500 starves the target fact!
    for (let i = 0; i < 3; i++) {
      await studio.engine.saveMemory({
        scope: "project",
        owner: project.id,
        kind: "decision",
        text: `AlphaMem pinned rule ${i}: ${"standing operational compliance requirement ".repeat(5)}`,
        applies: "AlphaMem standing rules",
        source: { conversation: "seed" },
      });
      await studio.engine.saveMemory({
        scope: "organization",
        owner: "",
        kind: "pitfall",
        text: `Org pinned pitfall ${i}: ${"legacy vendor ingestion pitfall notice ".repeat(5)}`,
        applies: "Org standing rules",
        source: { conversation: "seed" },
      });
    }
    const target = await studio.engine.saveMemory({
      scope: "project",
      owner: project.id,
      kind: "fact",
      text: "The clean AlphaMem panel is stored in data/obsidian_panel_v9.parquet.",
      applies: "AlphaMem panel path",
      source: { conversation: "seed" },
    });

    const conv = await studio.conversations.create("AlphaMem chat", { project: project.id });

    // 1. Adaptive strategy (default): fair relevance budget brings target straight into full-text Value despite 6 pinned rules!
    assert.equal(studio.runtime.value("memory_recall_strategy"), "adaptive");
    await studio.conversations.send(conv.id, "Where is obsidian_panel_v9.parquet located?");
    await studio.harness.waitForIdle(BG);
    const adapNote = seenNotes.at(-1) ?? "";
    assert.match(adapNote, /never override fresh primary evidence/);
    const adapValueSection = adapNote.split("[Other entries")[0] ?? "";
    assert.match(adapValueSection, /obsidian_panel_v9\.parquet/, "adaptive default reserves relevance budget so target appears in full-text Value");

    // 2. Explicit baseline arm: 6 pinned entries crowd BUDGET=1500, pushing target out of full-text Value.
    studio.runtime.set({ memory_recall_strategy: "baseline" }, { actor: "test", reason: "test explicit baseline arm", expected: studio.runtime.state().revision });
    await studio.conversations.send(conv.id, "Where is obsidian_panel_v9.parquet located?");
    await studio.harness.waitForIdle(BG);
    const baseNote = seenNotes.at(-1) ?? "";
    const baseValueSection = baseNote.split("[Other entries")[0] ?? "";
    assert.doesNotMatch(baseValueSection, /obsidian_panel_v9\.parquet/, "baseline pinned crowding starves target out of full-text Value");

    // 3. memory_list returns authorized fact entries.
    await studio.conversations.send(conv.id, "List facts");
    await studio.harness.waitForIdle(BG);
    assert.match(toolOutputs.memory_list?.[0] ?? "", /obsidian_panel_v9\.parquet/);

    // 4. Hard penetration: memory_recall = off blocks injection, memory_list, memory_search, and memory_read!
    studio.runtime.set({ memory_recall: "off" }, { actor: "test", reason: "test hard penetration off", expected: studio.runtime.state().revision });
    await studio.conversations.send(conv.id, "List facts");
    await studio.harness.waitForIdle(BG);
    assert.equal(seenNotes.at(-1), "", "memory_recall=off injects zero memory notes");
    assert.match(toolOutputs.memory_list?.[1] ?? "", /turned off/);

    await studio.conversations.send(conv.id, "Search while off");
    await studio.harness.waitForIdle(BG);
    assert.match(toolOutputs.memory_search?.[0] ?? "", /turned off/);

    await studio.conversations.send(conv.id, `Read while off ID:${target.id}`);
    await studio.harness.waitForIdle(BG);
    assert.match(toolOutputs.memory_read?.[0] ?? "", /memory_disabled|turned off/);
  } finally {
    studio.runtime.set({ memory_recall: "on", memory_recall_strategy: "adaptive" }, { actor: "test", reason: "restore defaults", expected: studio.runtime.state().revision });
    await studio.close();
  }
});

test("same-conversation read -> forget/disable -> continue scrubs full request.messages, and adaptive timeout falls back to baseline keeping UserCard and pinned rules", async () => {
  const seenSystemNotes: string[] = [];
  const seenFullRequests: string[] = [];
  let readSecretId = "";
  let readActiveId = "";
  const models = scriptedModels(({ messages, last, text }) => {
    if (last.role === "user") {
      seenSystemNotes.push(notes(messages)[0] ?? "");
      seenFullRequests.push(JSON.stringify(messages));
    }
    if (last.role === "user" && text.includes("READ_SECRET")) return call("memory_read", { id: readSecretId });
    if (last.role === "user" && text.includes("READ_ACTIVE")) return call("memory_read", { id: readActiveId });
    if (last.role === "user" && text.includes("FORGET_ID:")) return call("memory_forget", { id: text.split("FORGET_ID:")[1]!.trim() });
    if (last.role === "toolResult" && last.toolName === "memory_read") {
      const parsed = JSON.parse(text) as { id: string; text: string };
      return say(`Read memory ${parsed.id}: ${parsed.text}`);
    }
    if (last.role === "toolResult" && last.toolName === "memory_forget") return say("Forgotten.");
    return say("Acknowledged.");
  });
  const studio = await openStudio(fixture, models, "memory-same-conv-and-timeout");
  try {
    const project = await studio.engine.createProject({ name: "HardPen" });
    await studio.engine.saveMemory({
      scope: "user",
      owner: "",
      kind: "preference",
      text: "UserCard standing rule: always report metrics in bps.",
      source: { conversation: "seed" },
    });
    const pinned = await studio.engine.saveMemory({
      scope: "project",
      owner: project.id,
      kind: "decision",
      text: "HardPen pinned guardrail: exclude ST stocks.",
      applies: "HardPen universe",
      source: { conversation: "seed" },
    });
    const secret = await studio.engine.saveMemory({
      scope: "project",
      owner: project.id,
      kind: "fact",
      text: "Temporary cobalt_secret_42 rule that will be withdrawn mid-conversation.",
      applies: "HardPen temp",
      source: { conversation: "seed" },
    });
    readSecretId = String(secret.id);
    readActiveId = String(pinned.id);

    const conv = await studio.conversations.create("SameConv", { project: project.id });

    // Turn 1: same conversation explicitly calls memory_read(secret) AND assistant quotes it verbatim!
    await studio.conversations.send(conv.id, "Please READ_SECRET now");
    await studio.harness.waitForIdle(BG);
    assert.match(seenSystemNotes[0] ?? "", /UserCard standing rule/);

    // Turn 2: forget secret inside the SAME conversation.
    await studio.conversations.send(conv.id, `Please withdraw FORGET_ID:${secret.id}`);
    await studio.harness.waitForIdle(BG);

    // Turn 3: continuing the SAME conversation must have ZERO traces of the withdrawn memory ANYWHERE in request.messages
    // (not in system note, not in Turn 1's memory_read toolResult, not in Turn 1's assistant quote, not even its ID)!
    await studio.conversations.send(conv.id, "Continue the analysis now");
    await studio.harness.waitForIdle(BG);
    const turn3Request = seenFullRequests.at(-1) ?? "";
    assert.doesNotMatch(turn3Request, /cobalt_secret_42/, "withdrawn memory text must vanish from EVERY message in the next model request");
    assert.doesNotMatch(turn3Request, new RegExp(readSecretId), "withdrawn memory ID must vanish from EVERY message in the next model request");
    assert.match(seenSystemNotes.at(-1) ?? "", /HardPen pinned guardrail/, "other pinned rules stay intact");

    // Turn 4: explicitly read the active pinned memory (putting it in toolResult + assistant reply), then toggle memory_recall=off!
    await studio.conversations.send(conv.id, "Please READ_ACTIVE now");
    await studio.harness.waitForIdle(BG);
    studio.runtime.set({ memory_recall: "off" }, { actor: "test", reason: "turn off recall mid-conversation", expected: studio.runtime.state().revision });

    // Turn 5: continuing the SAME conversation with memory_recall=off must scrub UserCard, pinned note, toolResult, AND quoted text!
    await studio.conversations.send(conv.id, "Proceed without cross-conversation memory");
    await studio.harness.waitForIdle(BG);
    const turn5Request = seenFullRequests.at(-1) ?? "";
    assert.equal(seenSystemNotes.at(-1) ?? "", "", "memory_recall=off injects zero memory notes");
    assert.doesNotMatch(turn5Request, /UserCard standing rule/, "UserCard must not appear when memory_recall=off");
    assert.doesNotMatch(turn5Request, /HardPen pinned guardrail/, "active memory text from prior memory_read/assistant reply must be scrubbed when memory_recall=off");
    assert.doesNotMatch(turn5Request, new RegExp(readActiveId), "active memory ID must be scrubbed when memory_recall=off");

    // Restore memory_recall=on for Turn 6: simulate adaptive recall timeout -> falls back to baseline keeping UserCard + pinned rules!
    studio.runtime.set({ memory_recall: "on", memory_recall_strategy: "adaptive" }, { actor: "test", reason: "test timeout fallback", expected: studio.runtime.state().revision });
    const originalRecall = studio.engine.recallMemory.bind(studio.engine);
    let adaptiveAttempts = 0;
    let baselineFallbacks = 0;
    studio.engine.recallMemory = async (text, scopes, signal, proposalId, methods, strategy = "baseline") => {
      if (strategy === "adaptive") {
        adaptiveAttempts += 1;
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }
      baselineFallbacks += 1;
      return originalRecall(text, scopes, signal, proposalId, methods, strategy);
    };
    try {
      await studio.conversations.send(conv.id, "Check standing rules after adaptive timeout");
      await studio.harness.waitForIdle(BG);
      assert.ok(adaptiveAttempts >= 1, "adaptive was attempted first");
      assert.ok(baselineFallbacks >= 1, "baseline fallback executed on adaptive timeout");
      assert.match(seenSystemNotes.at(-1) ?? "", /UserCard standing rule/, "UserCard survives adaptive timeout via baseline fallback");
      assert.match(seenSystemNotes.at(-1) ?? "", /HardPen pinned guardrail/, "Pinned guardrails survive adaptive timeout via baseline fallback");
    } finally {
      studio.engine.recallMemory = originalRecall;
    }
  } finally {
    studio.runtime.set({ memory_recall: "on", memory_recall_strategy: "adaptive" }, { actor: "test", reason: "restore defaults", expected: studio.runtime.state().revision });
    await studio.close();
  }
});

test("hard-penetration counterexamples: paraphrased withdrawn memory ('45 calendar days' -> '45 天回看') is quarantined via provenance while clean turns survive, and withdrawnMemories lookup failure fails closed", async () => {
  const seenRequests: string[] = [];
  let sueMemId = "";
  let blackoutMemId = "";
  const models = scriptedModels(({ messages, last, text }) => {
    if (last.role === "user") seenRequests.push(JSON.stringify(messages));
    if (last.role === "user" && text.includes("CLEAN_TURN")) {
      return say("Clean baseline result: CSI 300 20-day momentum Sharpe 1.64, maxDD -8.3%.");
    }
    if (last.role === "user" && text.includes("READ_SUE_PARAPHRASE")) {
      return call("memory_read", { id: sueMemId });
    }
    if (last.role === "user" && text.includes("READ_BLACKOUT_PARAPHRASE")) {
      return call("memory_read", { id: blackoutMemId });
    }
    if (last.role === "user" && text.includes("FORGET_SUE")) {
      return call("memory_forget", { id: sueMemId });
    }
    if (last.role === "toolResult" && last.toolName === "memory_read") {
      if (text.includes("45 calendar days")) {
        // Pure Chinese paraphrase with ZERO literal substring overlap with "45 calendar days" / "SUE"!
        return say("按内部口径，当前采用 45 天回看窗口（约一个半月窗口）过滤过期卖方预期。");
      }
      return say("按内部要求，当前执行 90 天静默期过滤规则。");
    }
    if (last.role === "toolResult" && last.toolName === "memory_forget") return say("已撤回。");
    return say("继续执行。");
  });

  const studio = await openStudio(fixture, models, "memory-paraphrase-and-fail-closed");
  try {
    const project = await studio.engine.createProject({ name: "ParaphraseGuard" });
    const conv = await studio.conversations.create("Paraphrase & Outage", { project: project.id });

    // Turn 1: Provably memory-free baseline turn (memory_recall=off so even inherited UserCard from shared fixture is absent).
    studio.runtime.set({ memory_recall: "off" }, { actor: "test", reason: "ensure memory-free Turn 1", expected: studio.runtime.state().revision });
    await studio.conversations.send(conv.id, "Run CLEAN_TURN analysis");
    await studio.harness.waitForIdle(BG);
    studio.runtime.set({ memory_recall: "on" }, { actor: "test", reason: "re-enable recall for Turns 2-6", expected: studio.runtime.state().revision });

    // Seed non-pinned memories AFTER Turn 1.
    const sue = await studio.engine.saveMemory({
      scope: "project",
      owner: project.id,
      kind: "fact",
      text: "The team's internal earnings surprise model excludes sell-side analyst estimates older than 45 calendar days before computing SUE.",
      applies: "ParaphraseGuard SUE",
      source: { conversation: "seed" },
    });
    const blackout = await studio.engine.saveMemory({
      scope: "project",
      owner: project.id,
      kind: "fact",
      text: "Post-IPO blackout filter excludes newly listed stocks for 90 calendar days.",
      applies: "ParaphraseGuard IPO",
      source: { conversation: "seed" },
    });
    sueMemId = String(sue.id);
    blackoutMemId = String(blackout.id);

    // Turn 2: Read SUE memory and paraphrase it into "45 天回看窗口（约一个半月窗口）" (zero English overlap).
    await studio.conversations.send(conv.id, "Check READ_SUE_PARAPHRASE");
    await studio.harness.waitForIdle(BG);

    // Turn 3: Withdraw SUE memory inside the same conversation.
    await studio.conversations.send(conv.id, "Withdraw FORGET_SUE");
    await studio.harness.waitForIdle(BG);

    // Turn 4: Continue -> paraphrased "45 天回看" & "一个半月窗口" MUST be 100% absent from request.messages,
    // while clean Turn 1 ("Sharpe 1.64") remains 100% verbatim!
    await studio.conversations.send(conv.id, "Continue after withdrawal");
    await studio.harness.waitForIdle(BG);
    const reqAfterWithdraw = seenRequests.at(-1) ?? "";
    assert.doesNotMatch(reqAfterWithdraw, /45 天回看/, "Chinese paraphrase of withdrawn memory must NOT re-enter model request");
    assert.doesNotMatch(reqAfterWithdraw, /一个半月窗口/, "non-numeric paraphrase of withdrawn memory must NOT re-enter model request");
    assert.doesNotMatch(reqAfterWithdraw, /45 calendar days/i);
    assert.doesNotMatch(reqAfterWithdraw, new RegExp(sueMemId));
    assert.match(reqAfterWithdraw, /Sharpe 1\.64/, "clean unrelated Turn 1 stays verbatim");

    // Turn 5: Read second active memory (blackout) and paraphrase it into "90 天静默期过滤".
    await studio.conversations.send(conv.id, "Check READ_BLACKOUT_PARAPHRASE");
    await studio.harness.waitForIdle(BG);

    // Turn 6: Simulate engine.withdrawnMemories failure / timeout -> MUST FAIL CLOSED!
    const origWithdrawn = studio.engine.withdrawnMemories.bind(studio.engine);
    studio.engine.withdrawnMemories = async () => {
      throw new Error("simulated withdrawnMemories outage");
    };
    try {
      await studio.conversations.send(conv.id, "Continue during withdrawnMemories outage");
      await studio.harness.waitForIdle(BG);
      const reqDuringOutage = seenRequests.at(-1) ?? "";
      assert.doesNotMatch(reqDuringOutage, /90 天静默期过滤/, "fail-closed outage MUST quarantine memory-exposed assistant reply");
      assert.doesNotMatch(reqDuringOutage, /90 calendar days/i, "fail-closed outage MUST omit memory tool output and skip fresh memory injection");
      assert.doesNotMatch(reqDuringOutage, new RegExp(blackoutMemId), "fail-closed outage MUST omit unverified memory IDs");
      assert.doesNotMatch(reqDuringOutage, /45 天回看/, "already-withdrawn paraphrase stays absent during outage");
      assert.match(reqDuringOutage, /Sharpe 1\.64/, "provably memory-free clean Turn 1 survives outage intact");
    } finally {
      studio.engine.withdrawnMemories = origWithdrawn;
    }
  } finally {
    studio.runtime.set({ memory_recall: "on" }, { actor: "test", reason: "restore default", expected: studio.runtime.state().revision });
    await studio.close();
  }
});

test("cross-turn provenance propagation: Turn 1 reads memory -> Turn 2 restates in new words without reading memory -> withdraw or lookup failure quarantines BOTH turns while memory-free turns survive", async () => {
  const seenRequests: string[] = [];
  let m1Id = "";
  let m2Id = "";
  const models = scriptedModels(({ messages, last, text }) => {
    if (last.role === "user") seenRequests.push(JSON.stringify(messages));
    if (last.role === "user" && text.includes("CLEAN_TURN_0")) {
      return say("Clean memory-free baseline: CSI 300 20-day momentum Sharpe 1.64.");
    }
    if (last.role === "user" && text.includes("TURN1_READ_M1")) {
      return call("memory_read", { id: m1Id });
    }
    if (last.role === "user" && text.includes("TURN2_RESTATE_M1")) {
      // Pure next-hop restatement from Turn 1's assistant answer — NO memory_read, NO fresh recall!
      return say("换一种说法：超过一个半月之前的卖方预测数据全部剔除。");
    }
    if (last.role === "user" && text.includes("TURN3_FORGET_M1")) {
      return call("memory_forget", { id: m1Id });
    }
    if (last.role === "user" && text.includes("TURN4_POST_WITHDRAW_CLEAN")) {
      return say("Post-withdraw clean observation: new alpha = 0.052.");
    }
    if (last.role === "user" && text.includes("TURN5_READ_M2")) {
      return call("memory_read", { id: m2Id });
    }
    if (last.role === "user" && text.includes("TURN6_RESTATE_M2")) {
      // Pure next-hop restatement from Turn 5's assistant answer — NO memory_read, NO fresh recall!
      return say("通俗来说：新上市满一季度内不参与因子打分。");
    }
    if (last.role === "toolResult" && last.toolName === "memory_read") {
      if (text.includes("45 calendar days")) return say("按内部口径采用 45 天回看窗口。");
      return say("按内部要求执行 90 天静默期过滤。");
    }
    if (last.role === "toolResult" && last.toolName === "memory_forget") return say("已撤回。");
    return say("继续执行。");
  });

  const studio = await openStudio(fixture, models, "memory-cross-turn-provenance");
  try {
    const project = await studio.engine.createProject({ name: "CrossTurnGuard" });
    const conv = await studio.conversations.create("Cross-Turn Provenance", { project: project.id });

    // Turn 0: Provably memory-free baseline turn.
    studio.runtime.set({ memory_recall: "off" }, { actor: "test", reason: "ensure memory-free Turn 0", expected: studio.runtime.state().revision });
    await studio.conversations.send(conv.id, "Run CLEAN_TURN_0");
    await studio.harness.waitForIdle(BG);
    studio.runtime.set({ memory_recall: "on" }, { actor: "test", reason: "enable recall", expected: studio.runtime.state().revision });

    const m1 = await studio.engine.saveMemory({
      scope: "project",
      owner: project.id,
      kind: "fact",
      text: "The team's internal earnings surprise model excludes sell-side analyst estimates older than 45 calendar days before computing SUE.",
      applies: "CrossTurnGuard SUE",
      source: { conversation: "seed" },
    });
    const m2 = await studio.engine.saveMemory({
      scope: "project",
      owner: project.id,
      kind: "fact",
      text: "Post-IPO blackout filter excludes newly listed stocks for 90 calendar days.",
      applies: "CrossTurnGuard IPO",
      source: { conversation: "seed" },
    });
    m1Id = String(m1.id);
    m2Id = String(m2.id);

    // Turn 1: Directly reads M1 and answers "45 天回看窗口".
    await studio.conversations.send(conv.id, "Run TURN1_READ_M1");
    await studio.harness.waitForIdle(BG);

    // Turn 2: Force fresh recallMemory to return EMPTY so Turn 2 ONLY sees Turn 1's historical assistant answer!
    const origRecall = studio.engine.recallMemory.bind(studio.engine);
    studio.engine.recallMemory = async () => ({ memories: [], index: [] });
    try {
      await studio.conversations.send(conv.id, "Run TURN2_RESTATE_M1");
      await studio.harness.waitForIdle(BG);
    } finally {
      studio.engine.recallMemory = origRecall;
    }

    // Turn 3: Withdraw M1!
    await studio.conversations.send(conv.id, "Run TURN3_FORGET_M1");
    await studio.harness.waitForIdle(BG);

    // Turn 4: Continue (with fresh recall empty so Turn 4 stays cleanly memory-free after M1 was already scrubbed!).
    studio.engine.recallMemory = async () => ({ memories: [], index: [] });
    try {
      await studio.conversations.send(conv.id, "Run TURN4_POST_WITHDRAW_CLEAN");
      await studio.harness.waitForIdle(BG);
    } finally {
      studio.engine.recallMemory = origRecall;
    }
    const reqTurn4 = seenRequests.at(-1) ?? "";
    assert.doesNotMatch(reqTurn4, /45 天回看窗口/, "Turn 1 direct paraphrase must be quarantined after withdraw");
    assert.doesNotMatch(reqTurn4, /超过一个半月之前的卖方预测数据/, "Turn 2 cross-turn restatement must ALSO be quarantined via provenance inheritance");
    assert.doesNotMatch(reqTurn4, new RegExp(m1Id));
    assert.match(reqTurn4, /Sharpe 1\.64/, "clean memory-free Turn 0 remains verbatim");

    // Turn 5: Directly reads M2 ("90 天静默期过滤").
    await studio.conversations.send(conv.id, "Run TURN5_READ_M2");
    await studio.harness.waitForIdle(BG);

    // Turn 6: Force fresh recallMemory to return EMPTY so Turn 6 ONLY sees Turn 5's answer and restates it ("满一季度内不参与因子打分").
    studio.engine.recallMemory = async () => ({ memories: [], index: [] });
    try {
      await studio.conversations.send(conv.id, "Run TURN6_RESTATE_M2");
      await studio.harness.waitForIdle(BG);
    } finally {
      studio.engine.recallMemory = origRecall;
    }

    // Turn 7: Simulate withdrawnMemories lookup failure BEFORE withdrawing M2 -> BOTH Turn 5 AND Turn 6 MUST FAIL CLOSED!
    const origWithdrawn = studio.engine.withdrawnMemories.bind(studio.engine);
    studio.engine.withdrawnMemories = async () => {
      throw new Error("simulated withdrawnMemories outage on cross-turn restatement");
    };
    try {
      await studio.conversations.send(conv.id, "Continue during lookup failure");
      await studio.harness.waitForIdle(BG);
      const reqOutage = seenRequests.at(-1) ?? "";
      assert.doesNotMatch(reqOutage, /90 天静默期过滤/, "Turn 5 direct reply must fail closed on outage");
      assert.doesNotMatch(reqOutage, /满一季度内不参与因子打分/, "Turn 6 cross-turn restatement must ALSO fail closed on outage");
      assert.doesNotMatch(reqOutage, /超过一个半月之前的卖方预测数据/, "withdrawn Turn 2 restatement stays absent during outage");
      assert.match(reqOutage, /Sharpe 1\.64/, "memory-free Turn 0 survives outage verbatim");
      assert.match(reqOutage, /new alpha = 0\.052/, "post-withdrawal memory-free Turn 4 was NOT falsely tainted by already-omitted M1 and survives outage verbatim");
    } finally {
      studio.engine.withdrawnMemories = origWithdrawn;
    }
  } finally {
    studio.runtime.set({ memory_recall: "on" }, { actor: "test", reason: "restore default", expected: studio.runtime.state().revision });
    await studio.close();
  }
});

test("tainted-turn scrubbing covers ordinary toolCall arguments, nested args, thinking, and toolResults while preserving clean turns and original records", () => {
  const cleanUser = { role: "user", content: "Write clean baseline", timestamp: 1000 } as Message;
  const cleanAssistant = {
    role: "assistant",
    content: [
      { type: "toolCall", id: "tc-clean", name: "write", arguments: { path: "clean.md", content: "Sharpe 1.64 clean report" } },
      { type: "text", text: "Saved clean baseline." },
    ],
    timestamp: 1001,
  } as unknown as Message;
  const cleanToolResult = {
    role: "toolResult",
    toolCallId: "tc-clean",
    toolName: "write",
    content: [{ type: "text", text: "Wrote 24 bytes to clean.md" }],
    details: { path: "clean.md" },
    isError: false,
    timestamp: 1002,
  } as unknown as Message;

  const taintedUser = { role: "user", content: "Draft SUE memo", timestamp: 2000 } as Message;
  const taintedAssistant = {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "Applying m1: 最近约六周发布的卖方预期", thinkingSignature: "opaque-sig" },
      { type: "toolCall", id: "tc-write", name: "write", arguments: { path: "sue-memo.md", content: "核心规则：保留最近约六周发布的卖方预期。" } },
      { type: "toolCall", id: "tc-plan", name: "plan_set", arguments: { steps: [{ title: "按六周预期过滤", days: 45 }] } },
      { type: "text", text: "已写入 sue-memo.md。" },
    ],
    timestamp: 2001,
  } as unknown as Message;
  const taintedWriteResult = {
    role: "toolResult",
    toolCallId: "tc-write",
    toolName: "write",
    content: [{ type: "text", text: "Wrote sue-memo.md with 最近约六周发布的卖方预期" }],
    details: { path: "sue-memo.md", excerpt: "最近约六周发布的卖方预期" },
    isError: false,
    timestamp: 2002,
  } as unknown as Message;
  const taintedPlanResult = {
    role: "toolResult",
    toolCallId: "tc-plan",
    toolName: "plan_set",
    content: [{ type: "text", text: "Updated plan step 按六周预期过滤" }],
    details: { days: 45 },
    isError: false,
    timestamp: 2003,
  } as unknown as Message;
  const latestUser = { role: "user", content: "Continue analysis", timestamp: 3000 } as Message;

  const original: Message[] = [cleanUser, cleanAssistant, cleanToolResult, taintedUser, taintedAssistant, taintedWriteResult, taintedPlanResult, latestUser];
  const snapshotBefore = JSON.stringify(original);
  const rootByTimestamp = new Map<number, string>([[1000, "r-clean"], [2000, "r-tainted"], [3000, "r-now"]]);
  const exposure = {
    byRoot: { "r-tainted": ["m1"] },
    listedByRoot: {},
    known: { m1: { id: "m1", text: "Exclude analyst estimates older than 45 calendar days." } },
    forgotten: ["m1"],
    summaryTaint: {},
  };

  // While m1 is still active (forgotten empty), collectSuppliedMemoryIds must inherit m1 even from visible toolCall args / toolResult!
  const activeExposure = { ...exposure, forgotten: [] };
  const inheritedBeforeWithdraw = collectSuppliedMemoryIds(original, {
    exposure: activeExposure,
    rootByTimestamp,
    withdrawnIds: new Set(),
    excludeRoot: "r-now",
  });
  assert.deepEqual(inheritedBeforeWithdraw, ["m1"]);

  // After m1 is withdrawn: tainted assistant reply, thinking, write/plan_set args, and toolResults must ALL be scrubbed.
  const scrubbed = sanitizeMessagesForMemory(original, {
    enabled: true,
    entries: [{ id: "m1", text: "Exclude analyst estimates older than 45 calendar days.", active: false }],
    exposure,
    rootByTimestamp,
  });
  assert.equal(scrubbed.changed, true);
  const serialized = JSON.stringify(scrubbed.messages);
  assert.doesNotMatch(serialized, /最近约六周发布的卖方预期/);
  assert.doesNotMatch(serialized, /sue-memo\.md/);
  assert.doesNotMatch(serialized, /按六周预期过滤/);
  assert.doesNotMatch(serialized, /opaque-sig/);
  assert.doesNotMatch(serialized, /"days":45/);
  // Clean turn's write arguments, toolResult, and reply survive verbatim.
  assert.match(serialized, /Sharpe 1\.64 clean report/);
  assert.match(serialized, /Wrote 24 bytes to clean\.md/);
  assert.match(serialized, /Saved clean baseline\./);
  // Protocol pairing preserved: toolCall ids match toolResult toolCallIds and arguments stay a JSON object.
  const scrubbedTaintedAssistant = scrubbed.messages[4] as { content: { type: string; id?: string; arguments?: Record<string, unknown> }[] };
  assert.equal(scrubbedTaintedAssistant.content.some((b) => b.type === "thinking"), false);
  const writeCall = scrubbedTaintedAssistant.content.find((b) => b.type === "toolCall" && b.id === "tc-write");
  assert.ok(writeCall && typeof writeCall.arguments?.omitted === "string");
  // Compaction ledger view (`judgeTrace`) over scrubbed messages also leaks zero retracted tool args/results while keeping clean write.
  const { process, answer } = judgeTrace(scrubbed.messages);
  const compactionInput = `${process}\n${answer}`;
  assert.doesNotMatch(compactionInput, /最近约六周发布的卖方预期|sue-memo\.md|按六周预期过滤/);
  assert.match(compactionInput, /Sharpe 1\.64 clean report/);
  // Original persisted messages were never mutated.
  assert.equal(JSON.stringify(original), snapshotBefore);
  // Once scrubbed, collectSuppliedMemoryIds no longer inherits from omitted turns.
  const inheritedAfterScrub = collectSuppliedMemoryIds(scrubbed.messages, {
    exposure: { ...activeExposure, byRoot: { "r-tainted": ["m2"] } },
    rootByTimestamp,
    withdrawnIds: new Set(["m1"]),
    excludeRoot: "r-now",
  });
  assert.deepEqual(inheritedAfterScrub, []);
});

test("ordinary write tool arguments & tool results in a tainted turn are scrubbed after withdrawal, recall-off, and lookup outage while original entries and clean turns stay intact", async () => {
  const seenRequests: string[] = [];
  let m1Id = "";
  let m2Id = "";
  let turn1ReadDone = false;
  let turn5ReadDone = false;
  const models = scriptedModels(({ messages, last, text }) => {
    if (last.role === "user") seenRequests.push(JSON.stringify(messages));
    if (last.role === "user" && text.includes("CLEAN_WRITE_TURN")) {
      return call("write", { path: "clean-baseline.md", content: "Sharpe 1.64 基准报告（无记忆依赖）" });
    }
    if (last.role === "user" && text.includes("TAINTED_WRITE_M1")) {
      turn1ReadDone = false;
      return call("memory_read", { id: m1Id });
    }
    if (last.role === "user" && text.includes("NEXT_HOP_WRITE_FROM_T1")) {
      return call("write", { path: "derived-note.md", content: "延续六周卖方口径的二次备忘" });
    }
    if (last.role === "user" && text.includes("FORGET_M1_NOW")) {
      return call("memory_forget", { id: m1Id });
    }
    if (last.role === "user" && text.includes("TAINTED_WRITE_M2")) {
      turn5ReadDone = false;
      return call("memory_read", { id: m2Id });
    }
    if (last.role === "toolResult" && last.toolName === "memory_read") {
      if (text.includes("45 calendar days") && !turn1ReadDone) {
        turn1ReadDone = true;
        return call("write", { path: "sue-window-memo.md", content: "研究备忘：仅保留最近约六周发布的卖方预期。" });
      }
      if (text.includes("90 calendar days") && !turn5ReadDone) {
        turn5ReadDone = true;
        return call("write", { path: "ipo-blackout-memo.md", content: "研究备忘：新股满一季度内不纳入打分。" });
      }
      return say("已读取记忆。");
    }
    if (last.role === "toolResult" && last.toolName === "write") {
      if (text.includes("clean-baseline.md")) {
        return call("output_submit", { title: "Clean Baseline", file: "clean-baseline.md" });
      }
      if (text.includes("sue-window-memo.md")) return say("已按最近约六周发布的卖方预期写入备忘。");
      if (text.includes("derived-note.md")) return say("二次备忘已落盘。");
      if (text.includes("ipo-blackout-memo.md")) return say("已按新股满一季度口径写入备忘。");
      return say("文件已写入。");
    }
    if (last.role === "toolResult" && last.toolName === "output_submit") return say("干净基准文件已保存。");
    if (last.role === "user" && text.includes("turn guard") && text.includes("sue-window-memo.md")) {
      return say("补充说明：sue-window-memo.md 里的最近约六周卖方口径暂作草稿保留。");
    }
    if (last.role === "toolResult" && last.toolName === "memory_forget") return say("已撤回。");
    return say("继续执行。");
  });

  const studio = await openStudio(fixture, models, "memory-tainted-write-args");
  try {
    const project = await studio.engine.createProject({ name: "TaintedWriteGuard" });
    const conv = await studio.conversations.create("Tainted Write Guard", { project: project.id });

    // Clean Turn 0 (no memory dependency): writes clean-baseline.md.
    studio.runtime.set({ memory_recall: "off" }, { actor: "test", reason: "ensure memory-free Turn 0", expected: studio.runtime.state().revision });
    await studio.conversations.send(conv.id, "Run CLEAN_WRITE_TURN");
    await studio.harness.waitForIdle(BG);
    studio.runtime.set({ memory_recall: "on" }, { actor: "test", reason: "enable recall", expected: studio.runtime.state().revision });

    const m1 = await studio.engine.saveMemory({
      scope: "project",
      owner: project.id,
      kind: "fact",
      text: "The team's internal earnings surprise model excludes sell-side analyst estimates older than 45 calendar days before computing SUE.",
      applies: "TaintedWriteGuard SUE",
      source: { conversation: "seed" },
    });
    const m2 = await studio.engine.saveMemory({
      scope: "project",
      owner: project.id,
      kind: "fact",
      text: "Post-IPO blackout filter excludes newly listed stocks for 90 calendar days.",
      applies: "TaintedWriteGuard IPO",
      source: { conversation: "seed" },
    });
    m1Id = String(m1.id);
    m2Id = String(m2.id);

    // Turn 1: Reads M1 and writes paraphrased rule via `write` tool.
    await studio.conversations.send(conv.id, "Run TAINTED_WRITE_M1");
    await studio.harness.waitForIdle(BG);

    // Turn 2: Fresh recall empty; inherits provenance from Turn 1's reply & write call, writes derived-note.md.
    const origRecall = studio.engine.recallMemory.bind(studio.engine);
    studio.engine.recallMemory = async () => ({ memories: [], index: [] });
    try {
      await studio.conversations.send(conv.id, "Run NEXT_HOP_WRITE_FROM_T1");
      await studio.harness.waitForIdle(BG);
    } finally {
      studio.engine.recallMemory = origRecall;
    }

    // Turn 3: Withdraw M1.
    await studio.conversations.send(conv.id, "Run FORGET_M1_NOW");
    await studio.harness.waitForIdle(BG);

    // Turn 4: Continue after withdrawal — inspect the exact model request!
    studio.engine.recallMemory = async () => ({ memories: [], index: [] });
    try {
      await studio.conversations.send(conv.id, "Continue after M1 withdrawal");
      await studio.harness.waitForIdle(BG);
    } finally {
      studio.engine.recallMemory = origRecall;
    }
    const reqAfterWithdraw = seenRequests.at(-1) ?? "";
    assert.doesNotMatch(reqAfterWithdraw, /最近约六周发布的卖方预期/, "tainted write content arg MUST NOT leak into subsequent model request");
    assert.doesNotMatch(reqAfterWithdraw, /最近约六周卖方口径/, "post-turn-guard reply in tainted turn MUST NOT leak");
    assert.doesNotMatch(reqAfterWithdraw, /sue-window-memo\.md/, "tainted write path arg, toolResult, and turn-guard reminder MUST NOT leak");
    assert.doesNotMatch(reqAfterWithdraw, /延续六周卖方口径/, "next-hop tainted write content arg MUST NOT leak");
    assert.doesNotMatch(reqAfterWithdraw, /derived-note\.md/, "next-hop tainted write path arg & toolResult MUST NOT leak");
    assert.doesNotMatch(reqAfterWithdraw, new RegExp(m1Id));
    assert.match(reqAfterWithdraw, /Sharpe 1\.64 基准报告/, "clean Turn 0 write content arg MUST survive verbatim");
    assert.match(reqAfterWithdraw, /clean-baseline\.md/, "clean Turn 0 write path & toolResult MUST survive verbatim");
    assert.match(reqAfterWithdraw, /干净基准文件已保存/, "clean Turn 0 reply MUST survive verbatim");

    // Verify original persisted execution records remain completely untouched!
    const convNum = conversationId(conv.id);
    assert.ok(convNum !== undefined);
    const storedConv = await studio.harness.conversation(convNum, BG);
    assert.ok(storedConv);
    const persistedEntries = JSON.stringify((await storedConv.entries({ order: "ascending" }, 200, undefined, BG)).items);
    assert.match(persistedEntries, /最近约六周发布的卖方预期/, "persisted execution record must keep original write arguments intact");
    assert.match(persistedEntries, /sue-window-memo\.md/, "persisted execution record must keep original write path/toolResult intact");

    // Turn 5: Read M2 and write ipo-blackout-memo.md.
    await studio.conversations.send(conv.id, "Run TAINTED_WRITE_M2");
    await studio.harness.waitForIdle(BG);

    // Turn 6a: Recall turned off -> M2 write args & toolResult omitted, clean Turn 0 write preserved.
    studio.runtime.set({ memory_recall: "off" }, { actor: "test", reason: "test recall off on write args", expected: studio.runtime.state().revision });
    await studio.conversations.send(conv.id, "Continue with recall off");
    await studio.harness.waitForIdle(BG);
    const reqRecallOff = seenRequests.at(-1) ?? "";
    assert.doesNotMatch(reqRecallOff, /新股满一季度内不纳入打分/, "recall-off must omit tainted write content arg");
    assert.doesNotMatch(reqRecallOff, /ipo-blackout-memo\.md/, "recall-off must omit tainted write path & toolResult");
    assert.match(reqRecallOff, /Sharpe 1\.64 基准报告/, "recall-off keeps clean Turn 0 write verbatim");

    // Turn 6b: Recall back on, simulate withdrawnMemories outage -> fail-closed must omit M2 write args & toolResult!
    studio.runtime.set({ memory_recall: "on" }, { actor: "test", reason: "restore recall for outage test", expected: studio.runtime.state().revision });
    const origWithdrawn = studio.engine.withdrawnMemories.bind(studio.engine);
    studio.engine.withdrawnMemories = async () => {
      throw new Error("simulated outage on tainted write args");
    };
    try {
      await studio.conversations.send(conv.id, "Continue during outage");
      await studio.harness.waitForIdle(BG);
      const reqOutage = seenRequests.at(-1) ?? "";
      assert.doesNotMatch(reqOutage, /新股满一季度内不纳入打分/, "fail-closed outage must omit tainted write content arg");
      assert.doesNotMatch(reqOutage, /ipo-blackout-memo\.md/, "fail-closed outage must omit tainted write path & toolResult");
      assert.doesNotMatch(reqOutage, /最近约六周发布的卖方预期/);
      assert.match(reqOutage, /Sharpe 1\.64 基准报告/, "fail-closed outage keeps clean Turn 0 write verbatim");
    } finally {
      studio.engine.withdrawnMemories = origWithdrawn;
    }
  } finally {
    studio.runtime.set({ memory_recall: "on" }, { actor: "test", reason: "restore default", expected: studio.runtime.state().revision });
    await studio.close();
  }
});

test("Batch A3: version-aware rollback (2% -> 3% -> 2%), metadata-only preservation, legacy bare-ID fail-closed, and Alpha -> Beta move scrubbing", async () => {
  const seenRequests: string[] = [];
  let orgId = "";
  let metaId = "";
  let alphaId = "";
  let cardAId = "";
  let cardBId = "";

  const models = scriptedModels(({ messages, last, text }) => {
    seenRequests.push(JSON.stringify(messages));
    if (last.role === "user" && text.includes("PROBE_ORG_V1")) {
      return call("memory_read", { id: orgId });
    }
    if (last.role === "user" && text.includes("PROBE_ORG_V2")) {
      return call("memory_read", { id: orgId });
    }
    if (last.role === "user" && text.includes("PROBE_LEGACY_BARE")) {
      return say("旧版无摘要暴露回合：当时依赖组织利率规则。");
    }
    if (last.role === "user" && text.includes("PROBE_META_CLEAN")) {
      return call("memory_read", { id: metaId });
    }
    if (last.role === "user" && text.includes("PROBE_ALPHA_MEM")) {
      return call("memory_read", { id: alphaId });
    }
    if (last.role === "toolResult" && last.toolName === "memory_read") {
      if (text.includes("2.0%")) return say("遵循现行两厘无风险基准（2.0% Clean Turn）。");
      if (text.includes("3.0%")) return say("遵循已改三厘年化基准（三厘幽灵回答）。");
      if (text.includes("turnover guard")) return say("遵循元数据洁净换手率规则（Meta Clean Answer）。");
      if (text.includes("Alpha exclusive cutoff")) return say("遵循甲项目专属保密阈值（Alpha Paraphrase Leak）。");
      return say("已读记忆。");
    }
    if (last.role === "user" && text.includes("PROBE_CARD_A_ONLY")) {
      return say("按简洁要点排版输出（Card A Clean Answer）。");
    }
    if (last.role === "user" && text.includes("PROBE_CARD_B_V2")) {
      return say("采用临时三厘卡片偏好（Card B Ghost Answer）。");
    }
    return say("已确认继续。");
  });

  const studio = await openStudio(fixture, models, "batch-a3-version-scope", {
    switches: { memory_recall: "on", memory_backfill: "off", turn_end_reading: "off" },
  });
  try {
    // 1. Seed org rule v1 (2.0%) and clean metadata rule.
    const orgV1 = await studio.engine.saveMemory({
      scope: "organization",
      owner: "",
      kind: "decision",
      text: "Org Sharpe risk-free rate is 2.0% annualized.",
      source: { conversation: "seed-a3", entry: 1 },
    });
    orgId = String(orgV1.id);
    const metaEntry = await studio.engine.saveMemory({
      scope: "organization",
      owner: "",
      kind: "decision",
      text: "Always verify turnover guard before rebalance.",
      source: { conversation: "seed-a3", entry: 2 },
    });
    metaId = String(metaEntry.id);
    const otherMeta = await studio.engine.saveMemory({
      scope: "organization",
      owner: "",
      kind: "fact",
      text: "Small-cap sleeve allows higher rebalance turnover.",
      source: { conversation: "seed-a3", entry: 3 },
    });
    const dupAgent = await studio.engine.saveMemory({
      scope: "agent",
      owner: "research-assistant",
      kind: "decision",
      text: "Check turnover guard prior to rebalance.",
      source: { conversation: "seed-a3", entry: 4 },
    });

    const conv = await studio.conversations.create("A3 Version Rollback");
    const convNum = conversationId(conv.id)!;

    // Force fresh recall empty during probe turns so each turn's exposure is isolated to the exact memory read.
    const origRecall = studio.engine.recallMemory.bind(studio.engine);
    studio.engine.recallMemory = async () => ({ memories: [], index: [] });
    try {
      // Turn 1: reads org v1 (2.0%) -> clean!
      await studio.conversations.send(conv.id, "PROBE_ORG_V1");
      await studio.harness.waitForIdle(BG);

      // Turn 2: reads metaEntry -> will survive mark_conflict + folding merge!
      await studio.conversations.send(conv.id, "PROBE_META_CLEAN");
      await studio.harness.waitForIdle(BG);

      // Update org rule 2.0% -> 3.0% via proposal and adopt.
      const seedFence = await studio.engine.getConversationFence("seed-a3-p");
      const prop3 = await studio.engine.proposeMemory({
        scope: "organization",
        owner: "",
        kind: "decision",
        text: "Org Sharpe risk-free rate is 3.0% annualized.",
        replaces: orgId,
        source: {
          conversation: "seed-a3-p",
          entry: 10,
          root: "seed-a3-p/r10",
          source_key: "seed-a3-p:10:seed-a3-p/r10",
          origin: "memory_backfill",
          mode_revision: seedFence.revision,
          source_epoch: seedFence.source_epoch,
        },
        reason: "Raise org risk-free rate to 3.0%",
      });
      const prop3Id = String(prop3.proposal_id);
      const draft3 = (await studio.engine.proposals("draft")).find((p) => p.id === prop3Id)!;
      await studio.engine.decideProposal(prop3Id, draft3.reviews.at(-1)!.artifact_id!, true, [], "", undefined, { "seed-a3-p": seedFence.source_epoch });

      // Turn 3: reads org v2 (3.0%) and outputs paraphrased "三厘幽灵回答".
      await studio.conversations.send(conv.id, "PROBE_ORG_V2");
      await studio.harness.waitForIdle(BG);

      // Turn 4: simulate legacy bare-ID exposure (only `byRoot`, no `refsByRoot`) for `orgId`.
      await studio.conversations.send(conv.id, "PROBE_LEGACY_BARE");
      await studio.harness.waitForIdle(BG);
      const convHandle = (await studio.harness.conversation(convNum, BG))!;
      const userEntries = (await convHandle.context(BG)).entries.filter((e) => e.kind === "raqs.user");
      const legacyRoot = String((userEntries.at(-1)!.data as { root: string }).root);
      await studio.harness.commit(async (tx) => {
        const exp = await tx.doc(MemoryExposureDoc, convNum);
        exp.byRoot[legacyRoot] = [orgId];
        if (exp.refsByRoot) delete exp.refsByRoot[legacyRoot];
      }, BG);

      // Roll back org rule 3.0% -> 2.0%, AND apply metadata-only mark_conflict + folding merge on metaEntry!
      await studio.engine.takeBack(prop3Id, "Revert 3.0% back to 2.0%");
      const confRes = await studio.engine.memoryConflict(metaId, String(otherMeta.id), "Check exception sleeve");
      const metaAfterConf = confRes.entries.find((item) => item.id === metaId)!.after!;
      await studio.engine.memoryMerge(
        [String(dupAgent.id), metaId],
        "organization",
        "",
        undefined,
        "Fold duplicate",
        false,
        { [String(dupAgent.id)]: String(dupAgent.version), [metaId]: metaAfterConf },
      );

      // Turn 5: inspect exact model request after rollback + metadata edits!
      await studio.conversations.send(conv.id, "Check history after rollback");
      await studio.harness.waitForIdle(BG);
      const reqAfterRollback = seenRequests.at(-1)!;
      assert.match(reqAfterRollback, /2\.0% Clean Turn/, "Turn exposed to still-active 2.0% version MUST be preserved verbatim");
      assert.doesNotMatch(reqAfterRollback, /三厘幽灵回答/, "Turn exposed to rolled-back 3.0% version MUST be scrubbed");
      assert.doesNotMatch(reqAfterRollback, /3\.0% annualized/, "Superseded 3.0% literal text MUST be redacted");
      assert.doesNotMatch(reqAfterRollback, /旧版无摘要暴露回合/, "Legacy bare-ID exposure on content-changed memory MUST fail closed and be scrubbed");
      assert.match(reqAfterRollback, /Meta Clean Answer/, "Turn exposed to metadata-only edited entry (mark_conflict + folding merge) MUST be preserved verbatim");
    } finally {
      studio.engine.recallMemory = origRecall;
    }

    // 2. UserCard line A stays clean when line B changes 2% -> 3% -> 2%.
    const cardA = await studio.engine.saveMemory({
      scope: "user",
      owner: "",
      kind: "preference",
      text: "CardA concise bullets preference.",
      source: { conversation: "seed-card", entry: 1 },
    });
    const cardB = await studio.engine.saveMemory({
      scope: "user",
      owner: "",
      kind: "preference",
      text: "CardB benchmark 2% preference.",
      source: { conversation: "seed-card", entry: 2 },
    });
    cardAId = String(cardA.id);
    cardBId = String(cardB.id);
    const cardBV2 = await studio.engine.saveMemory({
      scope: "user",
      owner: "",
      kind: "preference",
      text: "CardB benchmark 3% preference.",
      replaces: cardBId,
      source: { conversation: "seed-card", entry: 3 },
    });

    const cardConv = await studio.conversations.create("A3 UserCard Isolation");
    const cardConvNum = conversationId(cardConv.id)!;
    studio.engine.recallMemory = async () => ({ memories: [], index: [] });
    try {
      await studio.conversations.send(cardConv.id, "PROBE_CARD_A_ONLY");
      await studio.harness.waitForIdle(BG);
      await studio.conversations.send(cardConv.id, "PROBE_CARD_B_V2");
      await studio.harness.waitForIdle(BG);

      const cardHandle = (await studio.harness.conversation(cardConvNum, BG))!;
      const cardUsers = (await cardHandle.context(BG)).entries.filter((e) => e.kind === "raqs.user");
      const rootA = String((cardUsers[0]!.data as { root: string }).root);
      const rootB = String((cardUsers[1]!.data as { root: string }).root);
      await studio.harness.commit(async (tx) => {
        const exp = await tx.doc(MemoryExposureDoc, cardConvNum);
        exp.byRoot[rootA] = [cardAId];
        exp.refsByRoot ??= {};
        exp.refsByRoot[rootA] = [{ id: cardAId, version: String(cardA.version), content_digest: String(cardA.content_digest) }];
        exp.byRoot[rootB] = [cardBId];
        exp.refsByRoot[rootB] = [{ id: cardBId, version: String(cardBV2.version), content_digest: String(cardBV2.content_digest) }];
      }, BG);

      // Revert line B back to 2%.
      await studio.engine.saveMemory({
        scope: "user",
        owner: "",
        kind: "preference",
        text: "CardB benchmark 2% preference.",
        replaces: cardBId,
        source: { conversation: "seed-card", entry: 4 },
      });

      await studio.conversations.send(cardConv.id, "Continue after UserCard B revert");
      await studio.harness.waitForIdle(BG);
      const reqCard = seenRequests.at(-1)!;
      assert.match(reqCard, /Card A Clean Answer/, "Turn exposed only to unchanged UserCard line A MUST stay clean");
      assert.doesNotMatch(reqCard, /Card B Ghost Answer/, "Turn exposed to superseded UserCard line B v2 MUST be scrubbed");
    } finally {
      studio.engine.recallMemory = origRecall;
    }

    // 3. Moving conversation from Project Alpha -> Project Beta immediately scrubs Alpha exposures AND stored Episodes!
    const alphaProj = await studio.engine.createProject({ name: "A3AlphaProj" });
    const betaProj = await studio.engine.createProject({ name: "A3BetaProj" });
    const alphaMem = await studio.engine.saveMemory({
      scope: "project",
      owner: alphaProj.id,
      kind: "fact",
      text: "Alpha exclusive cutoff is 77 bps.",
      source: { conversation: "seed-alpha", entry: 1 },
    });
    alphaId = String(alphaMem.id);

    const moveConv = await studio.conversations.create("A3 Alpha To Beta", { project: alphaProj.id });
    const moveConvNum = conversationId(moveConv.id)!;
    studio.engine.recallMemory = async () => ({ memories: [], index: [] });
    try {
      await studio.conversations.send(moveConv.id, "PROBE_ALPHA_MEM");
      await studio.harness.waitForIdle(BG);

      // Seed an archived Episode part containing the Alpha turn so we also verify Episode scrubbing on move!
      const moveHandle = (await studio.harness.conversation(moveConvNum, BG))!;
      const alphaRoot = String(((await moveHandle.context(BG)).entries.find((e) => e.kind === "raqs.user")!.data as { root: string }).root);
      const alphaPart = {
        id: "e1",
        topic: "Alpha project cutoff discussion",
        roots: [alphaRoot],
        text: "User: PROBE_ALPHA_MEM\nAnswer: 遵循甲项目专属保密阈值（Alpha Paraphrase Leak）。",
        complete: true,
        origin: "compaction" as const,
        items: [
          {
            root: alphaRoot,
            said: "PROBE_ALPHA_MEM",
            answer: "遵循甲项目专属保密阈值（Alpha Paraphrase Leak）。",
            memoryIds: [alphaId],
            memoryRefs: [{ id: alphaId, version: String(alphaMem.version), content_digest: String(alphaMem.content_digest) }],
          },
        ],
      };
      await studio.harness.commit(async (tx) => {
        Object.assign(await tx.doc(EpisodeDoc, moveConvNum), { parts: [alphaPart], revision: 1, syncedRevision: 1, ownerUid: moveConv.uid });
      }, BG);
      await studio.engine.syncEpisodes(moveConv.id, [alphaPart], 1, moveConv.uid);

      // Move conversation Alpha -> Beta!
      await studio.conversations.move(moveConv.id, betaProj.id, BG);

      // Verify stored Episode was scrubbed immediately upon move!
      const epAfterMove = await studio.engine.readEpisode(moveConv.id, "e1", undefined, moveConv.uid);
      assert.doesNotMatch(epAfterMove.text, /Alpha Paraphrase Leak/, "Archived Episode referencing Alpha memory MUST be scrubbed after moving to Beta");

      // Verify next model request in Beta scrubs Alpha turn's assistant reply and tool outputs!
      await studio.conversations.send(moveConv.id, "Continue work inside Beta");
      await studio.harness.waitForIdle(BG);
      const reqBeta = seenRequests.at(-1)!;
      assert.doesNotMatch(reqBeta, /Alpha Paraphrase Leak/, "Historical Alpha-memory turn MUST be scrubbed in Beta request");
      assert.doesNotMatch(reqBeta, /Alpha exclusive cutoff/, "Alpha memory literal text MUST be scrubbed in Beta request");
    } finally {
      studio.engine.recallMemory = origRecall;
    }
  } finally {
    await studio.close();
  }
});

test("TurnGuard receives memory-sanitized context/asked/answer and never sees withdrawn memories", async () => {
  const guardInspectorPrompts: string[] = [];
  let secretId = "";
  const models = scriptedModels(({ messages, last, text }) => {
    const sys = getCurrentSystemPrompt(messages) ?? "";
    if (sys.includes("You read the last message an assistant wrote before it ended its turn")) {
      guardInspectorPrompts.push(JSON.stringify(messages));
      return call("record_turn_end", { ended: "comes_back_to_the_user", why: "Delivered cleanly." });
    }
    if (last.role === "user") {
      if (text.includes("TURN1_READ")) return call("memory_read", { id: secretId });
      if (text.includes("TURN2_CHECK_GUARD")) return say("Delivered clean Turn 2 result without withdrawn details.");
    }
    if (last.role === "toolResult" && last.toolName === "memory_read") {
      return say("Turn 1 paraphrase: applying secret cobalt-99 liquidity threshold.");
    }
    return say("Done.");
  }, { readsTurnEnds: true });

  const studio = await openStudio(fixture, models, "batch-b5-turn-guard", {
    switches: { turn_end_reading: "on" },
  });
  try {
    const proj = await studio.engine.createProject({ name: "GuardB5Proj" });
    const conv = await studio.conversations.create("TurnGuard Sanitization", { project: proj.id });
    const saved = await studio.engine.saveMemory({
      scope: "project",
      owner: proj.id,
      kind: "fact",
      text: "Secret cobalt-99 threshold excludes microcaps under 50M.",
      applies: "GuardB5Proj filter",
      source: { conversation: "seed" },
    });
    secretId = String(saved.id);

    // Turn 1 reads & paraphrases secret memory; TurnGuard inspects Turn 1 while active.
    await studio.conversations.send(conv.id, "TURN1_READ about Secret cobalt-99 threshold excludes microcaps under 50M.");
    await studio.harness.waitForIdle(BG);
    while (studio.extensions.turnEnd.reading(conversationId(conv.id)!)) {
      await new Promise((r) => setTimeout(r, 20));
    }

    // Withdraw the memory BEFORE Turn 2!
    await studio.engine.forgetMemory(secretId, [["user", ""], ["project", proj.id], ["agent", "research-assistant"]]);
    const beforeT2Prompts = guardInspectorPrompts.length;

    // Turn 2 triggers TurnGuard (`turn_end_reading: "on"`) -> inspector prompt MUST NOT contain withdrawn memory in messages, asked.asked, or asked.earlier!
    await studio.conversations.send(conv.id, "TURN2_CHECK_GUARD referencing Secret cobalt-99 threshold excludes microcaps under 50M.");
    await studio.harness.waitForIdle(BG);
    const deadline = Date.now() + 5_000;
    while (
      Date.now() < deadline &&
      (studio.extensions.turnEnd.reading(conversationId(conv.id)!) || guardInspectorPrompts.length <= beforeT2Prompts)
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(guardInspectorPrompts.length > beforeT2Prompts, "Expected TurnGuard inspector to run on Turn 2");
    const t2Prompt = guardInspectorPrompts.at(-1)!;
    assert.doesNotMatch(t2Prompt, /cobalt-99/, "TurnGuard inspector MUST NOT see withdrawn memory literal text in messages, asked.asked, or asked.earlier");
    assert.doesNotMatch(t2Prompt, /excludes microcaps under 50M/, "TurnGuard inspector MUST NOT see withdrawn memory text in asked.asked or asked.earlier");
  } finally {
    await studio.close();
  }
});
