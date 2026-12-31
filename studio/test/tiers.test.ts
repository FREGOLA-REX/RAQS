// Tools by tier (platform design §63): with tool_loading=tiered a conversation is offered its role's core in full and
// names the rest with one line each; find loads what it names; full keeps today's assembly.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { forkBoundary } from "../src/agent/fork.ts";
import { brief, catalogNames, catalogText, catalogTools, chooseTools, CORE, rank, scoredTools, type TierRole } from "../src/agent/tiers.ts";
import { heldTools, toolContracts, turnEndGuard } from "../src/agent/guard.ts";
import type { JsonObject } from "../src/engine/client.ts";
import { call, type Fixture, openStudio, proposeBuild, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

const offered = (messages: readonly Message[]) => getCurrentTools(messages).map((tool) => tool.name);

test("healthy public capability misses are recorded once at the outer lookup, while held tools and memory-only searches do not miss (§77)", async () => {
  const models = scriptedModels(({ last, text }) => {
    if (last.role === "user" && text === "Find a capability") return call("find", { query: "warehouse spectrometer calibration", kinds: ["skill", "agent"] });
    if (last.role === "user" && text === "Use a held tool") return call("find", { query: "data_describe", kinds: ["tool", "skill"] });
    if (last.role === "user" && text === "Only search memory") return call("find", { query: "warehouse spectrometer calibration", kinds: ["memory"] });
    return say("Lookup completed.");
  });
  const studio = await openStudio(fixture, models, "capability-misses");
  try {
    const { id } = await studio.conversations.create();
    for (const text of ["Find a capability", "Use a held tool", "Only search memory"]) {
      await studio.conversations.send(id, text);
      await studio.harness.waitForIdle(BG);
    }
    await studio.extensions.facts.flush();
    const misses = (await studio.engine.workMisses()).misses.filter((item) => item.user_conversation === id);
    assert.equal(misses.length, 1, "the nested empty skill search is owned by find, even when another kind serves the outer lookup");
    assert.deepEqual([misses[0]!.tool, misses[0]!.node, misses[0]!.conversation], ["find", "research-assistant", id]);
    assert.equal(misses[0]!.query, "warehouse spectrometer calibration");
    assert.ok(misses[0]!.root.startsWith(`${id}/`));
    const matrix = await studio.engine.workFactsMatrix([id]);
    assert.equal((matrix.misses as JsonObject[]).length, 1);
    assert.ok(!(matrix.assets as JsonObject[]).some((item) => item.asset === null), "misses never become asset-use observations");
  } finally { await studio.close(); }
});

test("standalone skill lookup records a healthy empty result in both loading modes, but a partially failed find records no miss (§77)", async () => {
  for (const mode of ["full", "tiered"]) {
    const models = scriptedModels(({ last, text }) => {
      if (last.role === "user" && text === "Search skills") return call("skill_search", { query: "warehouse spectrometer calibration" });
      if (last.role === "user" && text === "Search with an unavailable finder") return call("find", { query: "warehouse spectrometer calibration", kinds: ["skill", "agent"] });
      return say("Lookup completed.");
    });
    const studio = await openStudio(fixture, models, `capability-misses-${mode}`, { switches: { tool_loading: mode } });
    try {
      // Studios in this test file share one engine fixture; their local conversation ids can coincide.
      const before = new Set((await studio.engine.workMisses()).misses.map((item) => item.key));
      const ours = async () => (await studio.engine.workMisses()).misses.filter((item) => !before.has(item.key));
      const { id } = await studio.conversations.create();
      await studio.conversations.send(id, "Search skills");
      await studio.harness.waitForIdle(BG);
      await studio.extensions.facts.flush();
      assert.equal((await ours()).length, 1);
      if (mode === "tiered") {
        const recall = studio.engine.recallAssetResult;
        try {
        studio.engine.recallAssetResult = async () => { throw new Error("finder unavailable for this check"); };
        await studio.conversations.send(id, "Search with an unavailable finder");
        await studio.harness.waitForIdle(BG);
        await studio.extensions.facts.flush();
        const find = (await (await studio.conversations.conversation(id)).context(BG)).messages.findLast((message) => message.role === "toolResult" && message.toolName === "find");
        assert.equal((find?.role === "toolResult" ? find.details : undefined as any)?.capability?.healthy, false);
        assert.match(find?.role === "toolResult" ? JSON.stringify(find.content) : "", /incomplete/i, "the caller sees search health, rather than only hidden metadata");
        assert.equal((await ours()).length, 1, "a failed requested finder cannot establish absence");
        } finally { studio.engine.recallAssetResult = recall; }
        const recallResult = studio.engine.recallAssetResult;
        try {
          studio.engine.recallAssetResult = async () => ({ items: [], retrieval: { degraded: true } });
          await studio.conversations.send(id, "Search skills");
          await studio.harness.waitForIdle(BG);
          await studio.extensions.facts.flush();
          assert.equal((await ours()).length, 1, "an explicitly degraded empty response is not a capability miss");
          const response = (await (await studio.conversations.conversation(id)).context(BG)).messages.findLast(message => message.role === "toolResult" && message.toolName === "skill_search");
          assert.match(response?.role === "toolResult" ? JSON.stringify(response.content) : "", /incomplete/i);
        } finally { studio.engine.recallAssetResult = recallResult; }
      }
    } finally { await studio.close(); }
  }
});

test("a degraded core tool scorer suppresses misses while a failed shadow scorer leaves actual BM25 misses observable (§77)", async () => {
  for (const ranking of ["core", "shadow"]) {
    const models = scriptedModels(({ last }) => last.role === "user" ? call("find", { query: "zzzxqv irreducibleplasma", kinds: ["tool"] }) : say("Lookup completed."));
    const studio = await openStudio(fixture, models, `capability-ranking-${ranking}`, { switches: { tool_ranking: ranking, retrieval: "hybrid" } });
    const rank = studio.engine.rankTools;
    try {
      const before = new Set((await studio.engine.workMisses()).misses.map((item) => item.key));
      studio.engine.rankTools = async () => ({ tools: [], reranked: false, degraded: true });
      const { id } = await studio.conversations.create("Lookup health", { autoTitle: false });
      await studio.conversations.send(id, "Look for a tool");
      await studio.harness.waitForIdle(BG);
      await studio.extensions.facts.flush();
      const recorded = (await studio.engine.workMisses()).misses.filter((item) => !before.has(item.key));
      assert.equal(recorded.length, ranking === "core" ? 0 : 1);
    } finally { studio.engine.rankTools = rank; await studio.close(); }
  }
});

test("tiered: the conversation's core is offered in full, the rest is named with a line, and find loads by name", async () => {
  const seen: { tools: string[]; prompt: string }[] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    if (last.role === "user") seen.push({ tools: offered(messages), prompt: getCurrentSystemPrompt(messages) ?? "" });
    if (last.role === "user" && text === "Draft a study") return call("find", { query: "study_draft", kinds: ["tool"] });
    if (last.role === "toolResult" && last.toolName === "find") {
      seen.push({ tools: offered(messages), prompt: getCurrentSystemPrompt(messages) ?? "" });
      return say("Loaded.");
    }
    return say("ok");
  });
  const studio = await openStudio(fixture, models, "tiers-on", { switches: { tool_loading: "tiered" } });
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Draft a study");
    await studio.harness.waitForIdle(BG);
    const [first, afterFind] = seen;
    // Its own job includes controlling the work it starts (C1 on r44: without work_stop resident, the assistant started a unit
    // told to stop another before it found work_stop).
    for (const name of ["find", "lookup", "workspace_overview", "skill_read", "data_describe", "study_inspect", "present", "work_start", "work_stop", "plan_control"]) assert.ok(first!.tools.includes(name), `${name} is in the conversation's core`);
    for (const name of ["study_draft", "strategy_save", "team_start", "tool_search", "memory_search", "output_find"]) assert.ok(!first!.tools.includes(name), `${name} is not offered until loaded`);
    assert.match(first!.prompt, /- memory_search: /, "the finders by kind are named, for when a filter is needed");
    assert.match(first!.prompt, /- study_draft: /, "study_draft is named with its line");
    assert.doesNotMatch(first!.prompt, /- tool_search: /, "find is the way in: tool_search is not listed");
    assert.ok(afterFind!.tools.includes("study_draft"), "find loaded study_draft for the next call");
    assert.ok(first!.tools.length < 40, `the full set is small (${first!.tools.length})`);
  } finally {
    await studio.close();
  }
});

test("full: every tool in scope offered in full, with no find and no catalog", async () => {
  let tools: string[] = [];
  let prompt = "";
  const models = scriptedModels(({ messages, last }) => {
    if (last.role === "user") {
      tools = offered(messages);
      prompt = getCurrentSystemPrompt(messages) ?? "";
    }
    return say("ok");
  });
  const studio = await openStudio(fixture, models, "tiers-off", { switches: { tool_loading: "full" } });
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Hello");
    await studio.harness.waitForIdle(BG);
    assert.ok(tools.includes("study_draft") && tools.includes("strategy_save"));
    assert.ok(!tools.includes("find") && !tools.includes("lookup"));
    assert.doesNotMatch(prompt, /More tools are yours to load/);
  } finally {
    await studio.close();
  }
});

test("a tool's line is its first sentence within 160 characters; ranking puts an exact name first", () => {
  assert.equal(brief("Draft a study. More detail follows here."), "Draft a study.");
  assert.ok(brief("x".repeat(400)).length <= 160);
  const docs = [{ name: "study_draft", text: "Draft a study request" }, { name: "study_list", text: "List studies, a study draft is not here" }];
  assert.equal(rank("study_draft", docs, 1)[0], "study_draft");
  assert.equal(rank("list studies", docs, 1)[0], "study_list");
  const chinese = [{ name: "factor_read", text: "读取因子诊断与样本窗口" }, { name: "data_describe", text: "描述市场数据和交易日历" }];
  assert.deepEqual(rank("因子诊断", chinese, 2), ["factor_read"]);
  assert.deepEqual(rank("日历", chinese, 2), ["data_describe"]);
  for (const [role, names] of Object.entries(CORE)) assert.ok(names.length > 0 && new Set(names).size === names.length, `${role}'s core has no repeats`);
});

// The recall gate of §63.5, on the reference harness's eval_skill_router schema: a need in an agent's words and the tools any of
// which answers it. With tiered tools a miss here is a chain that never starts, so a typical case must be found in the
// top three by the real find, over the real tools' lines.
type Case = { need: string; any?: string[]; all?: string[]; none?: string[]; tag: "typical" | "multi_intent" | "edge" | "negative" | "ambiguous" };
const RECALL: Case[] = [
  { need: "draft a study measuring 20-day momentum on the SSE 50 after costs", any: ["study_draft"], tag: "typical" },
  { need: "refresh market data to the latest day", any: ["data_refresh"], tag: "typical" },
  { need: "download daily data for the CSI 300 constituents", any: ["data_fetch"], tag: "typical" },
  { need: "save this configuration as a strategy candidate", any: ["strategy_save"], tag: "typical" },
  { need: "compare two finished studies on the shared objective", any: ["study_compare"], tag: "typical" },
  { need: "list earlier studies about reversal", any: ["study_list"], tag: "typical" },
  { need: "start a research team with independent approaches", any: ["team_start", "team_draft"], tag: "typical" },
  { need: "define a custom factor from a formula", any: ["factor_custom"], tag: "typical" },
  { need: "look up factors already measured for momentum", any: ["factor_find"], tag: "typical" },
  { need: "start automatic research on an adopted strategy", any: ["improvement_run", "improvement_draft"], tag: "typical" },
  { need: "how is automatic research going", any: ["improvement_status"], tag: "typical" },
  { need: "find text in a broker report", any: ["resource_search"], tag: "typical" },
  { need: "read a section of a source in the library", any: ["resource_read"], tag: "typical" },
  { need: "open the strategy page for the user", any: ["ui_open"], tag: "typical" },
  { need: "find an agent who can read broker reports", any: ["agents_find"], tag: "typical" },
  { need: "export the run's daily account as a CSV file", any: ["records_export"], tag: "typical" },
  { need: "find outputs from earlier work in this project", any: ["output_find"], tag: "typical" },
  { need: "search skills for checking data coverage", any: ["skill_search"], tag: "typical" },
  { need: "find a workspace file by its name", any: ["files_find"], tag: "typical" },
  { need: "a strategy's tracked record since adoption", any: ["strategy_record"], tag: "typical" },
  { need: "run the sealed holdout evaluation of a candidate", any: ["study_evaluate"], tag: "typical" },
  { need: "draft a learning study from feedback", any: ["learning_draft", "learning_candidates"], tag: "edge" },
  { need: "read a result view of a run", any: ["result_view"], tag: "edge" },
  { need: "read an evidence artifact", any: ["artifact_read"], tag: "edge" },
  { need: "how did the adopted momentum strategy do since it was adopted", any: ["strategy_record"], tag: "typical" },
  { need: "search the broker reports for what they say about turnover", any: ["resource_search"], tag: "typical" },
  { need: "outline the sections of a broker report before reading", any: ["resource_outline"], tag: "typical" },
  { need: "export a table of results as a file", any: ["records_export"], tag: "edge" },
  { need: "look up what I remember about point-in-time membership", any: ["memory_search"], tag: "typical" },
  { need: "draft a study and then save the winner as a strategy", all: ["study_draft", "strategy_save"], tag: "multi_intent" },
  { need: "refresh the data and then draft a study on it", all: ["data_refresh", "study_draft"], tag: "multi_intent" },
  { need: "find earlier outputs and compare two finished studies", all: ["output_find", "study_compare"], tag: "multi_intent" },
  { need: "compare strategies", any: ["study_compare", "strategy_record"], tag: "ambiguous" },
  { need: "improve the strategy", any: ["improvement_draft", "improvement_run", "strategy_save"], tag: "ambiguous" },
  { need: "check the data", any: ["data_describe", "data_refresh", "data_sample"], tag: "ambiguous" },
  { need: "write a poem about the sea", none: ["study_draft", "strategy_save", "data_refresh", "team_start"], tag: "negative" },
  { need: "what time is it in Shanghai", none: ["study_draft", "strategy_save", "improvement_run", "data_fetch"], tag: "negative" },
  { need: "say thanks to the user", none: ["study_draft", "team_start", "strategy_save"], tag: "negative" },
  // No tool adds a member: find names Agent Builder and loads nothing (G2-direct on r44, 94's case).
  { need: "create a new team member who owns data checks", none: ["team_start", "team_draft", "learning_draft", "improvement_run", "improvement_brief", "agents_find"], tag: "negative" },
];

test("recall: every typical need finds its tool in find's top three, over the real tools' lines", async () => {
  const outcomes: { need: string; loaded: string[] }[] = [];
  let current = "";
  const models = scriptedModels(({ last }) => {
    if (last.role === "user") return call("find", { query: current, kinds: ["tool"], limit: 3 });
    return say("ok");
  });
  const studio = await openStudio(fixture, models, "tiers-recall", { switches: { tool_loading: "tiered" } });
  try {
    for (const item of RECALL) {
      current = item.need;
      const { id } = await studio.conversations.create();
      await studio.conversations.send(id, item.need);
      await studio.harness.waitForIdle(BG);
      const result = (await (await studio.conversations.conversation(id)).context(BG)).messages.find((message) => message.role === "toolResult" && message.toolName === "find");
      outcomes.push({ need: item.need, loaded: ((result?.role === "toolResult" ? result.details : undefined) as { loaded?: string[] } | undefined)?.loaded ?? [] });
    }
  } finally {
    await studio.close();
  }
  // A case passes when any of `any` is in the top three, all of `all` are, and none of `none` is; top-1 is the first hit.
  const scored = RECALL.map((item, index) => {
    const loaded = outcomes[index]!.loaded;
    const pass = (!item.any || item.any.some((name) => loaded.includes(name))) && (!item.all || item.all.every((name) => loaded.includes(name))) && (!item.none || !item.none.some((name) => loaded.includes(name)));
    const top1 = item.any ? item.any.includes(loaded[0] ?? "") : item.all ? item.all.includes(loaded[0] ?? "") : !item.none?.includes(loaded[0] ?? "");
    return { ...item, loaded, pass, top1 };
  });
  const by = (tag: Case["tag"]) => scored.filter((item) => item.tag === tag);
  const line = (tag: Case["tag"]) => `${tag} ${by(tag).filter((item) => item.pass).length}/${by(tag).length} (top-1 ${by(tag).filter((item) => item.top1).length})`;
  const misses = scored.filter((item) => !item.pass);
  const report = misses.map((item) => `${item.tag} "${item.need}": wanted ${(item.any ?? item.all ?? []).join("|") || `none of ${item.none!.join("|")}`}, got ${item.loaded.join(", ") || "nothing"}`).join("\n");
  const positive = scored.filter((item) => item.tag !== "negative");
  console.log(`RECALL@3 ${positive.filter((item) => item.pass).length}/${positive.length}, top-1 ${positive.filter((item) => item.top1).length}/${positive.length}; ${(["typical", "multi_intent", "edge", "ambiguous", "negative"] as const).map(line).join("; ")}${report ? `\n${report}` : ""}`);
  // A typical miss blocks (§63.5); the other tags are reported, and recall@3 over every positive case must reach 95%.
  assert.deepEqual(misses.filter((item) => item.tag === "typical").map((item) => item.need), [], report);
  assert.ok(positive.filter((item) => item.pass).length >= Math.ceil(0.95 * positive.length), `recall@3 under 95%:\n${report}`);
});

const textOf = (message: Message | undefined): string => (message?.role === "toolResult" ? message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("") : "");
const json = (message: Message | undefined): Record<string, any> => {
  try {
    return JSON.parse(textOf(message)) as Record<string, any>;
  } catch {
    return {};
  }
};
const opening = (messages: readonly Message[]) => {
  const first = messages.find((message) => message.role === "user");
  return typeof first?.content === "string" ? first.content : JSON.stringify(first?.content ?? "");
};

test("find answers with an agent's assets and lookup with outputs and material, each through the caller's own finders (§63.2)", async () => {
  const results: Record<string, string> = {};
  const models = scriptedModels(({ last, text }) => {
    if (last.role === "user" && text === "Assets") return call("find", { query: "point-in-time membership of the index" });
    if (last.role === "user" && text === "Material") return call("lookup", { query: "momentum" });
    if (last.role === "toolResult") results[last.toolName] = textOf(last);
    return say("ok");
  });
  const studio = await openStudio(fixture, models, "tiers-split", { switches: { tool_loading: "tiered" } });
  try {
    const saved = await studio.engine.saveMemory({ scope: "organization", owner: "", kind: "pitfall", text: "SSE 50 point-in-time membership before 2015 is missing from the index data.", source: { conversation: "test" } });
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Assets");
    await studio.harness.waitForIdle(BG);
    await studio.conversations.send(id, "Material");
    await studio.harness.waitForIdle(BG);
    const found = results.find ?? "";
    for (const part of ["Tools", "Skills (skill_search", "Agents (agents_find", "Memory (memory_search"]) assert.ok(found.includes(part), `find answers with ${part}: ${found.slice(0, 400)}`);
    assert.ok(found.includes(String(saved.id)), "the remembered pitfall is found, to read with memory_read");
    for (const part of ["Outputs (", "Studies (", "Library sources (", "Workspace files ("]) assert.ok(!found.includes(part), `find never answers with ${part}`);
    const looked = results.lookup ?? "";
    for (const part of ["Outputs (output_find", "Studies (study_list"]) assert.ok(looked.includes(part), `lookup answers with ${part}: ${looked.slice(0, 400)}`);
    for (const part of ["Tools loaded", "Skills (", "Agents (", "Memory ("]) assert.ok(!looked.includes(part), `lookup never answers with ${part}`);
  } finally {
    await studio.close();
  }
});

test("material_lookup=named: lookup is named in the catalog and loaded through find like any other tool", async () => {
  const seen: { tools: string[]; prompt: string }[] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    if (last.role === "user") seen.push({ tools: offered(messages), prompt: getCurrentSystemPrompt(messages) ?? "" });
    if (last.role === "user" && text === "Earlier work") return call("find", { query: "lookup", kinds: ["tool"] });
    if (last.role === "toolResult" && last.toolName === "find") seen.push({ tools: offered(messages), prompt: "" });
    return say("ok");
  });
  const studio = await openStudio(fixture, models, "tiers-lookup-named", { switches: { tool_loading: "tiered", material_lookup: "named" } });
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Earlier work");
    await studio.harness.waitForIdle(BG);
    assert.ok(!seen[0]!.tools.includes("lookup") && seen[0]!.tools.includes("find"));
    assert.match(seen[0]!.prompt, /- lookup: Look up what already exists/);
    assert.ok(seen[1]!.tools.includes("lookup"), "find loaded lookup by its name");
  } finally {
    await studio.close();
  }
});

// The scripted check of §63.5 per role: the same work run with tool_loading full and tiered, each role's first request
// read as the model received it. Tiered offers the role's core and nothing more, keeps every tool full offered within
// reach (offered or named), names nothing outside the role's scope, and lookup goes where material is read. The sizes are
// printed: they are what the A/B's context column starts from.
const ROLE_BY_OPENING: [string, TierRole][] = [
  ["idea A for the team", "team_member"],
  ["idea B for the team", "team_member"],
  ["Which idea holds better", "team_lead"],
  ["Coordinate a reading of the report", "coordinator"],
  ["Read the report and cite pages", "agent_unit"],
  ["Measure momentum IC", "research_study"],
  ["Learn from the captured work", "learning_study"],
];
const roleOf = (messages: readonly Message[]): TierRole => ROLE_BY_OPENING.find(([words]) => opening(messages).includes(words))?.[1] ?? "conversation";
type Request = { tools: { name: string; size: number }[]; prompt: string };
/** Outside each role's scope by design: never offered or named to it. */
const OUTSIDE: Partial<Record<TierRole, string[]>> = {
  conversation: ["team_stage", "team_select", "board_read", "learning_diagnose", "study_finish", "backtest_run"],
  agent_unit: ["work_start", "team_start", "plan_make", "team_stage"],
  learning_study: ["lookup", "output_find", "work_start", "team_start", "team_stage"],
  team_lead: ["learning_diagnose", "backtest_run", "study_finish"],
};

/** The assistant's steps, each starting one role's work; the team goes last, as its lead waits on its members. */
const STEPS = ["Coordinate", "Reader", "Study", "Learn", "Team"];

async function roles(name: string, switches: Record<string, string>, install: boolean): Promise<Map<TierRole, Request>> {
  const seen = new Map<TierRole, Request>();
  const pending = new Map<string, [string, JsonObject]>();
  // A deferred tool is loaded through find by its exact name first, as an agent does.
  const use = (tools: string[], tool: string, args: JsonObject) => {
    if (tools.includes(tool)) return call(tool, args);
    pending.set("assistant", [tool, args]);
    return call("find", { query: tool, kinds: ["tool"] });
  };
  const models = scriptedModels(({ messages, last, text, tools }) => {
    const role = roleOf(messages);
    if (last.role === "user" && !seen.has(role)) seen.set(role, { tools: getCurrentTools(messages).map((tool) => ({ name: tool.name, size: JSON.stringify(tool).length })), prompt: getCurrentSystemPrompt(messages) ?? "" });
    if (role === "team_member") return say("Member: done.");
    if (role === "team_lead") return last.role === "user" && text.startsWith("Work:") ? call("team_stage", { members: [{ title: "Idea A", brief: "Work on idea A for the team." }, { title: "Idea B", brief: "Work on idea B for the team." }] }) : say("Waiting for the members.");
    if (role === "coordinator") return say("Coordinated: nothing more to hand on.");
    if (role === "agent_unit") return say("Read: momentum persists (p. 4).");
    if (role === "research_study") return say("Measured.");
    if (role === "learning_study") return say("Nothing to propose.");
    // What arrived since the assistant last spoke: a unit's report can arrive beside a tool's result, so both are read.
    const fresh = messages.slice(messages.findLastIndex((message) => message.role === "assistant") + 1);
    const result = fresh.find((message) => message.role === "toolResult");
    const step = fresh.map((message) => (message.role === "user" && typeof message.content === "string" ? message.content : "")).find((content) => STEPS.includes(content));
    if (result?.role === "toolResult") {
      if (result.toolName === "find" && pending.has("assistant")) {
        const [tool, args] = pending.get("assistant")!;
        pending.delete("assistant");
        return call(tool, args);
      }
      if (result.toolName === "experience_capture") {
        const captured = json(result);
        return use(tools, "learning_draft", { objective: "Learn what a coordination should confirm first.", feedback_refs: [captured.artifact_id], source_tasks: captured.source_tasks, new_asset_ids: ["coordination-checks"] });
      }
      if (result.toolName === "learning_draft") return call("work_start", { title: "Learn", research: true, objective: "Learn from the captured work.", study_draft: json(result).draft_id });
      if (result.toolName === "data_prepare_example") return use(tools, "study_draft", { objective: "Momentum IC.", dataset: json(result).id, auto_fields: [], budget: { experiments: 2 } });
      if (result.toolName === "study_draft") return call("work_start", { title: "Momentum", research: true, objective: "Measure momentum IC.", study_draft: json(result).draft_id });
    }
    if (step === "Coordinate") return call("work_start", { title: "Coordinate", objective: "Coordinate a reading of the report." });
    if (step === "Reader") return call("work_start", { title: "Reading", objective: "Read the report and cite pages.", agent: "agent-reader" });
    if (step === "Study") return use(tools, "data_prepare_example", { professional: true });
    if (step === "Learn") return use(tools, "experience_capture", { unit: "u1" });
    if (step === "Team") return use(tools, "team_start", { title: "Two ideas", question: "Which idea holds better, A or B, on this material?", topology: "diverge", kind: "work" });
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, name, { switches });
  try {
    if (install) {
      const proposal = await proposeBuild(studio.engine, {
        build_id: "build-test",
        asset_id: "agent-reader",
        asset: { kind: "agent", name: "Report Reader", scope: "Reads broker reports", content: { role: { owns: ["Reading reports"], notOwns: ["Trading"] }, instructions: "Read the broker report you are handed and list its hypotheses, each with its page.", capabilities: ["research"], card: { summary: "Reads broker reports", tags: [] }, samples: ["Read a report", "List hypotheses"] } },
        record: { note: "operator installation for the test" },
        rationale: "Seed for the test",
        parent_version: null,
      });
      const review = await studio.engine.reviewProposal(proposal.proposal_id, { reviewer: "test operator", findings: [{ checked: "content" }], passed: true });
      await studio.engine.decideProposal(proposal.proposal_id, review, true);
    }
    const { id } = await studio.conversations.create();
    for (const step of STEPS) {
      await studio.conversations.send(id, step);
      await studio.harness.waitForIdle(BG);
    }
    // A team's members start once its lead has staged them, which may come after the assistant's turn is idle.
    for (let tries = 0; tries < 1_200 && !seen.has("team_member"); tries++) await delay(50);
  } finally {
    await studio.close();
  }
  return seen;
}

test("per role: tiered offers the core, keeps every tool in scope within reach, names nothing outside it, and puts lookup where material is read", async () => {
  const full = await roles("tiers-roles-full", { tool_loading: "full" }, true);
  const tiered = await roles("tiers-roles-tiered", { tool_loading: "tiered" }, false);
  const all: TierRole[] = ["conversation", "coordinator", "agent_unit", "research_study", "learning_study", "team_lead", "team_member"];
  const rows: string[] = [];
  const size = (request: Request) => request.tools.reduce((sum, tool) => sum + tool.size, 0);
  for (const role of all) {
    const [before, after] = [full.get(role), tiered.get(role)];
    assert.ok(before && after, `${role} ran in both arms (full: ${[...full.keys()].join(", ")}; tiered: ${[...tiered.keys()].join(", ")})`);
    const offeredBefore = new Set(before.tools.map((tool) => tool.name));
    const offeredAfter = new Set(after.tools.map((tool) => tool.name));
    const named = catalogNames(after.prompt);
    const core = new Set([...CORE[role], "find"]);
    for (const name of offeredAfter) assert.ok(core.has(name), `${role}: ${name} is offered in full only when its core names it`);
    for (const name of offeredBefore) if (name !== "tool_search") assert.ok(offeredAfter.has(name) || named.has(name), `${role}: ${name}, in its scope, stays within reach`);
    for (const name of named) assert.ok(!offeredAfter.has(name), `${role}: ${name} is named or offered, not both`);
    for (const name of OUTSIDE[role] ?? []) assert.ok(!offeredAfter.has(name) && !named.has(name), `${role}: ${name} is outside its scope`);
    assert.ok(!offeredAfter.has("tool_search") && !named.has("tool_search"), `${role}: find is the way in`);
    assert.equal(offeredAfter.has("lookup"), CORE[role].includes("lookup"), `${role}: lookup where material is read`);
    const catalog = catalogText(after.prompt).length;
    const largest = [...after.tools].sort((a, b) => b.size - a.size).slice(0, 3).map((tool) => `${tool.name} ${tool.size}`).join(", ");
    rows.push(`${role.padEnd(15)} full ${String(offeredBefore.size).padStart(3)} tools ${String(size(before)).padStart(6)} + instructions ${String(before.prompt.length).padStart(6)} = ${String(size(before) + before.prompt.length).padStart(6)} | tiered ${String(offeredAfter.size).padStart(3)} tools ${String(size(after)).padStart(6)} + instructions ${String(after.prompt.length).padStart(6)} = ${String(size(after) + after.prompt.length).padStart(6)} (catalog ${catalog}, ${named.size} named; largest: ${largest})`);
  }
  console.log(`Characters per role's first request:\n${rows.join("\n")}`);
});

test("a call to a tool the catalog names but that was not loaded does not run, and the next request says how to load it; one outside the scope gets no such note", async () => {
  const notes: string[] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    const note = messages.findLast((message) => message.role === "system" && typeof message.content === "string" && message.content.includes("not loaded, so the call did not run"));
    if (last.role === "toolResult") notes.push(note && typeof note.content === "string" ? note.content : "");
    if (last.role === "user" && text === "Draft now") return call("study_draft", { objective: "Momentum IC." });
    if (last.role === "user" && text === "Stage a team") return call("team_stage", { members: [] });
    return say("ok");
  }, { loadsTools: false });
  const studio = await openStudio(fixture, models, "tiers-unloaded", { switches: { tool_loading: "tiered" } });
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Draft now");
    await studio.harness.waitForIdle(BG);
    await studio.conversations.send(id, "Stage a team");
    await studio.harness.waitForIdle(BG);
    assert.match(notes[0] ?? "", /^\[study_draft is in your catalog but was not loaded, so the call did not run\. Load it with find by name/);
    assert.equal(notes[1], "", "team_stage is outside the conversation's scope: the harness's own answer stands");
  } finally {
    await studio.close();
  }
});

test("a branch, as a replay, is forked from its source and keeps the tools its source had loaded", async () => {
  const offeredAt: string[][] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    if (last.role === "user" && text === "Draft a study") return call("find", { query: "study_draft", kinds: ["tool"] });
    if (last.role === "user" && text === "Again") offeredAt.push(offered(messages));
    return say("ok");
  });
  const studio = await openStudio(fixture, models, "tiers-fork", { switches: { tool_loading: "tiered" } });
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Draft a study");
    await studio.harness.waitForIdle(BG);
    const at = forkBoundary(await (await studio.conversations.conversation(id)).context(BG));
    const branch = await studio.conversations.fork(id, Number(at));
    await studio.conversations.send(branch.id, "Again");
    await studio.harness.waitForIdle(BG);
    assert.ok(offeredAt[0]?.includes("study_draft"), "the branch offers what its source loaded");
    assert.ok(offeredAt[0]?.includes("find"));
  } finally {
    await studio.close();
  }
});

test("recommendation lines: with the switches on, a request names catalog tools likely useful and earlier outputs bearing on it, apart; off, neither", async () => {
  const notes: string[][] = [];
  const models = scriptedModels(({ messages, last }) => {
    if (last.role === "user") notes.push(messages.flatMap((message) => (message.role === "system" && typeof message.content === "string" && /^\[(Likely useful here|Earlier work that may bear)/.test(message.content) ? [message.content] : [])));
    return say("ok");
  });
  const studio = await openStudio(fixture, models, "tiers-recommend", { switches: { tool_loading: "tiered" } });
  try {
    await studio.engine.syncOutputs("tiers-seed", null, [{ key: "reply:1", title: "Momentum on the SSE 50 after costs", summary: "Twenty-day momentum held up after costs on the SSE 50.", body: null, body_digest: null, attachments: [], source: {}, evidence: [], at: 1 }], true);
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Draft a study of momentum on the SSE 50 after costs");
    await studio.harness.waitForIdle(BG);
    assert.deepEqual(notes[0], [], "off by default: no line");
    studio.runtime.set({ asset_recommendations: "on", material_recommendations: "on" }, { actor: "test", reason: "recommendation lines", expected: studio.runtime.store.read().revision });
    await studio.conversations.send(id, "Draft a study of momentum on the SSE 50 after costs");
    await studio.harness.waitForIdle(BG);
    const [assets, material] = [notes[1]!.find((note) => note.startsWith("[Likely useful here")), notes[1]!.find((note) => note.startsWith("[Earlier work"))];
    assert.match(assets ?? "", /study_draft/, "the catalog tool for drafting a study is named");
    assert.doesNotMatch(assets ?? "", /Momentum on the SSE 50/, "the assets' line names no output");
    assert.match(material ?? "", /- Momentum on the SSE 50 after costs \(/, "the earlier output is named with its id");
  } finally {
    await studio.close();
  }
});

test("find loads the tools a query names in full, and otherwise only hits near the best (a live chain loaded two of four for nothing)", () => {
  const lines = [
    { name: "web_search", text: "Search the web for current facts and sources: titles, addresses, snippets and dates." },
    { name: "web_read", text: "Read a web page or online PDF and keep it in the Library as a snapshot to cite." },
    { name: "memory_search", text: "Look up what you remember by what the work needs now." },
    { name: "resource_search", text: "Find where terms occur across research resources (broker reports, papers)." },
  ];
  assert.deepEqual(rank("web_search, web_read", lines, 4), ["web_search", "web_read"], "named in full: exactly those");
  const found = rank("search the web for a current fact", lines, 4);
  assert.equal(found[0], "web_search");
  assert.ok(!found.includes("resource_search") && !found.includes("memory_search"), found.join(", "));
});

test("asked how to add a member: conversations offer capability_propose directly, while worker roles without it name Agent Builder (G2-direct on r44)", async () => {
  const results: string[] = [];
  const queries = ["create a new team member who owns data checks", "add a dedicated agent for data audits to the organization"];
  let current = "";
  const models = scriptedModels(({ last, text }) => {
    if (last.role === "user") return call("find", { query: current, kinds: ["tool"], limit: 5 });
    if (last.role === "toolResult" && last.toolName === "find") results.push(text);
    return say("Done.");
  });
  const studio = await openStudio(fixture, models, "tiers-builder", { switches: { tool_loading: "tiered" } });
  try {
    for (const query of queries) {
      current = query;
      const { id } = await studio.conversations.create();
      await studio.conversations.send(id, query);
      await studio.harness.waitForIdle(BG);
    }
    for (const result of results) {
      assert.match(result, /capability_propose/, result);
      assert.doesNotMatch(result, /Tools loaded, yours from now on/, result);
    }
    // For roles without capability_propose (e.g. a delegated unit), chooseTools still surfaces Agent Builder and loads nothing.
    const workerChoice = await chooseTools(
      "create a new team member who owns data checks",
      [{ name: "read", description: "Read a workspace file." }],
      [{ name: "study_draft", description: "Draft a study." }, { name: "team_start", description: "Start a research team." }],
      undefined,
      5,
    );
    assert.deepEqual(workerChoice.loaded, []);
    assert.match(workerChoice.userStep ?? "", /No tool adds a member\. Agent Builder creates one/);
  } finally {
    await studio.close();
  }
});

test("find names a tool the agent already holds when it fits the step best (94's reading of G2b on r40)", async () => {
  let result = "";
  const models = scriptedModels(({ last, text }) => {
    if (last.role === "user") return call("find", { query: "audit point-in-time index membership on rebalance dates and the members missing a bar", kinds: ["tool"], limit: 8 });
    if (last.role === "toolResult" && last.toolName === "find") result = text;
    return say("Done.");
  });
  const studio = await openStudio(fixture, models, "tiers-held", { switches: { tool_loading: "tiered" } });
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Check membership");
    await studio.harness.waitForIdle(BG);
    assert.match(result, /Already yours, call it directly:\n- data_describe:/, result);
  } finally {
    await studio.close();
  }
});


test("find ranks tools by the retrieval core's probabilities when the reranker ran, and by its own BM25 otherwise (§69 step 4)", async () => {
  const documents = [
    { name: "resource_read", text: "Read a section of a Library source by its outline." },
    { name: "read", text: "Read a workspace file by its path." },
    { name: "web_search", text: "Search the web for pages." },
  ];
  const core = (tools: { name: string; score: number }[], reranked = true, score_kind = "probability") => async () => ({ tools, reranked, score_kind });
  // Near the best and above the floor; a tail below either is not loaded.
  assert.deepEqual((await scoredTools(core([{ name: "resource_read", score: 0.92 }, { name: "read", score: 0.41 }, { name: "web_search", score: 0.08 }]), "open a section of a broker report", documents, 5)).map((item) => item.name), ["resource_read", "read"]);
  assert.deepEqual(await scoredTools(core([{ name: "web_search", score: 0.004 }]), "the weather", documents, 5), [], "nothing above the floor loads nothing");
  // A tool named in full loads that one, whatever the scores.
  assert.deepEqual((await scoredTools(core([{ name: "resource_read", score: 0.9 }]), "web_search", documents, 5)).map((item) => item.name), ["web_search"]);
  // No reranker, a failure or no core: the BM25 ranking as before.
  const bm25 = rank("read a section of a Library source", documents, 5);
  assert.deepEqual((await scoredTools(core([{ name: "web_search", score: 0.99 }], true, "listwise_cosine_uncalibrated"), "read a section of a Library source", documents, 5)).map((item) => item.name), bm25, "actual reranking does not make an uncalibrated cosine a routing probability");
  assert.deepEqual((await scoredTools(async () => ({ tools: [{ name: "web_search", score: 0.99 }], reranked: true }), "read a section of a Library source", documents, 5)).map((item) => item.name), bm25, "missing score semantics cannot enter a probability floor");
  assert.deepEqual((await scoredTools(core([{ name: "web_search", score: 1 }], false), "read a section of a Library source", documents, 5)).map((item) => item.name), bm25);
  assert.deepEqual((await scoredTools(async () => { throw new Error("engine down"); }, "read a section of a Library source", documents, 5)).map((item) => item.name), bm25);
  assert.deepEqual((await scoredTools(undefined, "read a section of a Library source", documents, 5)).map((item) => item.name), bm25);
});


test("find's choice: tools named in full, a held identifier among them shown as yours, and a held word like read never named (r60)", async () => {
  const tool = (name: string, description: string) => ({ name, description });
  const residents = [tool("read", "Read a workspace file by its path."), tool("learning_diagnose", "Record the diagnosis of a learning study."), tool("artifact_read", "Read an evidence record.")];
  const deferred = [tool("playbook_propose", "Propose an agent's next Playbook."), tool("resource_read", "Read one section of a Library source, with page citations.")];
  assert.deepEqual(await chooseTools("artifact_read learning_diagnose playbook_propose", residents, deferred, undefined, 5), { loaded: ["playbook_propose"], held: ["learning_diagnose", "artifact_read"] }, "11's set: a held tool named beside a loadable one stays shown");
  const reading = await chooseTools("read a section of a source in the Library", residents, deferred, undefined, 5);
  assert.ok(reading.loaded.includes("resource_read"), `the held read names nothing: ${JSON.stringify(reading)}`);
});

test("catalogTools, heldTools, and toolContracts recognize digits, uppercase, and structured registrations (lookup_v2, MCP_Foo)", () => {
  const prompt = [
    "More tools are yours to load when a step needs one: call find with the tool's name, or with what you need. Until it is loaded, a tool listed here cannot be called. Before you say you lack a tool or access, look here and load what fits.",
    "- lookup_v2: Search financial filings v2 with citations.",
    "- MCP_Foo: Query external MCP Foo connector.",
    "- ns:tool-1.2: Versioned namespaced helper.",
    "- plain_tool: Legacy snake_case tool.",
  ].join("\n");

  const parsed = catalogTools(prompt);
  assert.deepEqual(
    parsed.map((t) => t.name),
    ["lookup_v2", "MCP_Foo", "ns:tool-1.2", "plain_tool"],
  );
  const names = catalogNames(prompt);
  for (const expected of ["lookup_v2", "MCP_Foo", "ns:tool-1.2", "plain_tool"]) {
    assert.ok(names.has(expected), `catalogNames must include ${expected}`);
  }
  const messages: Message[] = [{ role: "system", content: prompt, timestamp: 1 } as unknown as Message];
  assert.deepEqual(heldTools(messages), ["lookup_v2", "MCP_Foo", "ns:tool-1.2", "plain_tool"]);
  assert.deepEqual(
    toolContracts(messages).map((t) => [t.name, t.description_complete]),
    [
      ["lookup_v2", false],
      ["MCP_Foo", false],
      ["ns:tool-1.2", false],
      ["plain_tool", false],
    ],
  );
  // Structured deferred ToolRegistration[] bypasses regex parsing completely when supplied
  const structuredDeferred = [
    { name: "lookup_v2", description: "Structured v2 lookup." },
    { name: "MCP_Foo", description: "Structured MCP tool." },
  ];
  assert.deepEqual(heldTools([], structuredDeferred), ["lookup_v2", "MCP_Foo"]);
  assert.deepEqual(toolContracts([], structuredDeferred), [
    { name: "lookup_v2", purpose: "Structured v2 lookup.", description_complete: false },
    { name: "MCP_Foo", purpose: "Structured MCP tool.", description_complete: false },
  ]);
});

test("RA-V2-08(b): turnEndGuard passes structured deferred registrations into heldTools/toolContracts in production flow", async () => {
  let observedHolds: string[] = [];
  let observedContracts: { name: string; purpose: string; description_complete?: boolean }[] = [];
  let resolveRead!: () => void;
  const readDone = new Promise<void>((resolve) => { resolveRead = resolve; });

  const guardExt = turnEndGuard({
    awaits: async () => false,
    read: async (inputs) => {
      observedHolds = [...(inputs.holds ?? [])];
      observedContracts = [...(inputs.contracts ?? [])];
      resolveRead();
      return { ended: "comes_back_to_the_user", why: "checked" };
    },
    remind: async () => undefined,
    asked: async () => ({ asked: "Run lookup_v2" }),
    unsubmitted: async () => [],
    view: async () => ({ head: undefined, entries: [], contributions: [], messages: [{ role: "system", content: "No text catalog here.", timestamp: 1 } as never] }),
    deferred: async () => [
      { name: "lookup_v2", description: "Search filings v2." },
      { name: "MCP_Foo", description: "Query MCP Foo connector." },
    ],
  });

  // Trigger onYield hook directly through the extension definition
  const onYield = (guardExt.extension.hooks ?? [])
    .map((h) => (h as { handlers?: { onYield?: (...args: unknown[]) => Promise<unknown> } }).handlers?.onYield)
    .find(Boolean);
  assert.ok(onYield, "turnEndGuard exposes onYield hook");
  await onYield(
    { role: "assistant", content: [{ type: "text", text: "Answer." }], stopReason: "stop" },
    {
      conversationId: "1",
      snapshot: async () => undefined,
    },
    BG,
  );
  await readDone;
  assert.deepEqual(observedHolds, ["lookup_v2", "MCP_Foo"]);
  assert.deepEqual(observedContracts, [
    { name: "lookup_v2", purpose: "Search filings v2.", description_complete: false },
    { name: "MCP_Foo", purpose: "Query MCP Foo connector.", description_complete: false },
  ]);
  await guardExt.stop();
});
