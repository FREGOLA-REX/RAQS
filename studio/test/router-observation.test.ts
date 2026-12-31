import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { chooseTools, type ToolRanking, type ToolScorer } from "../src/agent/tiers.ts";
import { call, openStudio, say, scriptedModels, startEngine } from "./support.ts";

const residents = [{ name: "artifact_read", description: "Read a captured source original" }];
const deferred = [{ name: "study_draft", description: "Prepare a research study protocol" }, { name: "web_search", description: "Search public web material" }];

test("router observations retain the actual policy without changing choices or making extra scorer calls", async () => {
  for (const query of ["artifact_read study_draft", "research study protocol", "unrelated neutron lens"]) {
    const before = await chooseTools(query, residents, deferred, undefined, 5);
    let trace: ToolRanking | undefined;
    const after = await chooseTools(query, residents, deferred, undefined, 5, value => { trace = value; });
    assert.deepEqual(after, before);
    assert.ok(trace);
    if (query.includes("study_draft")) { assert.equal(trace.basis, "exact"); assert.ok(trace.candidates.every(item => item.score === null)); }
    else assert.equal(trace.basis, "bm25");
    assert.deepEqual(await chooseTools(query, residents, deferred, undefined, 5, () => { throw Error("observer unavailable"); }), before);
  }
  let calls = 0, trace: ToolRanking | undefined;
  const core: ToolScorer = async () => { calls++; return { tools: [{ name: "study_draft", score: 0.9 }, { name: "web_search", score: 0.1 }], reranked: true, score_kind: "probability" }; };
  const before = await chooseTools("research protocol", residents, deferred, core, 5);
  const after = await chooseTools("research protocol", residents, deferred, core, 5, value => { trace = value; });
  assert.deepEqual(after, before);
  assert.equal(calls, 2, "one scorer call for each selection, with or without observation");
  assert.equal(trace!.basis, "probability");
  const uncalibrated: ToolScorer = async () => ({ tools: [{ name: "web_search", score: 9 }], reranked: true, score_kind: "logit" });
  assert.deepEqual(await chooseTools("research study protocol", residents, deferred, uncalibrated, 5, value => { trace = value; }), await chooseTools("research study protocol", residents, deferred, undefined, 5));
  assert.equal(trace!.basis, "bm25");
  assert.equal(trace!.fallback, "uncalibrated_scores");
});

test("the normal find receipt durably retains exact-match evidence and scope health after reopening", async () => {
  const fixture = await startEngine();
  const models = () => scriptedModels(({ last }) => last.role === "user" ? call("find", { query: "study_draft", kinds: ["tool"] }) : say("The requested tool is loaded."));
  const studio = await openStudio(fixture, models(), "router-native-receipt", { switches: { tool_loading: "tiered" } });
  let reopened: Awaited<ReturnType<typeof openStudio>> | undefined;
  try {
    const made = await studio.conversations.create("Recorded routing", { autoTitle: false });
    await studio.conversations.send(made.id, "Find the study drafting tool.");
    await studio.harness.waitForIdle(BG);
    const get = async (runtime: typeof studio) => {
      const view = await (await runtime.conversations.conversation(made.id)).context(BG);
      return view.messages.find(message => message.role === "toolResult" && message.toolName === "find");
    };
    const message = await get(studio); assert.ok(message?.role === "toolResult" && !message.isError);
    const detail = message.details as { capability: { healthy: boolean }; routing: { basis: string; candidates: { name: string; score: number | null; exact?: boolean }[]; loaded: string[]; healthy: boolean; candidate_count: number; omitted: number } };
    assert.equal(detail.routing.basis, "exact");
    assert.equal(detail.routing.healthy, detail.capability.healthy);
    assert.ok(detail.routing.loaded.includes("study_draft"));
    assert.ok(detail.routing.candidates.some(item => item.name === "study_draft" && item.exact && item.score === null));
    assert.equal(detail.routing.candidates.length + detail.routing.omitted, detail.routing.candidate_count);
    assert.ok(detail.routing.candidates.length <= 64);
    const retained = structuredClone(message.details);
    await studio.close();
    reopened = await openStudio(fixture, models(), "router-native-receipt", { resume: false, switches: { tool_loading: "tiered" } });
    const restored = await get(reopened); assert.ok(restored?.role === "toolResult");
    assert.deepEqual(restored.details, retained);
  } finally { await reopened?.close(); await studio.close(); await fixture.close(); }
});
