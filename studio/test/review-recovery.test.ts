// Receipt durability and revision admission are distinct boundaries; reopen the actual checks owner between them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { EngineClient, ProposalItem } from "../src/engine/client.ts";
import { ProposalChecks } from "../src/learning/checks.ts";
import { call, scriptedModels } from "./support.ts";

const choice = () => ({ provider: "faux", modelId: "faux-1", thinking: "off" as const });

test("a reopened checks owner resumes the persisted negative receipt once, without rereviewing or repeating an empty revision", async () => {
  const item = { id: "proposal-controlled", source: "study-controlled", asset_id: "playbook-reader", parent_version: "parent", candidate_version: "candidate", asset: { kind: "playbook", name: "Reader", scope: "Controlled", content: { instructions: "Preserve source qualifications." } }, parent: null, refs: [], reviews: [], revision: { round: 0, running: false, attempted: false } } as unknown as ProposalItem;
  const saved = Promise.withResolvers<void>(), released = Promise.withResolvers<void>();
  let reviews = 0, revisions = 0;
  const engine = {
    proposals: async () => [item], assetHistory: async () => ({ active: "parent" }), proposalEvidence: async () => [], organization: async () => ({ version: "organization", tree: { nodes: {} }, nodes: [] }),
    reviewProposal: async (_id: string, body: ProposalItem["reviews"][number]) => { reviews++; item.reviews.push({ ...body, artifact_id: "review-receipt" }); saved.resolve(); await released.promise; return "review-receipt"; },
  } as unknown as EngineClient;
  const plan = async () => ({ sources: [], held: null, protect: [], grounded: true });
  const initial = new ProposalChecks(engine, scriptedModels(() => call("record_review", { passed: false, findings: [{ aspect: "evidence", verdict: "fail", reasons: "Controlled repairable finding." }] })), choice, async () => { revisions++; return true; }, async () => { throw new Error("No replay for a negative review"); }, plan, undefined, undefined, () => false);
  const checking = initial.checkOnce().catch(error => error);
  try {
    await saved.promise; const stopping = initial.stop(); await delay(0); released.resolve(); await stopping; await checking;
    assert.equal(reviews, 1); assert.equal(revisions, 0); assert.equal(item.reviews.at(-1)?.passed, false);
    const reopen = () => new ProposalChecks(engine, scriptedModels(() => { throw new Error("The persisted candidate must not be reviewed again"); }), choice, async () => { revisions++; Object.assign(item.revision!, { attempted: true, running: true }); return true; }, async () => { throw new Error("No replay for a negative review"); }, plan, undefined, undefined, () => false);
    const recovered = reopen();
    try { assert.equal(await recovered.checkOnce(), true); assert.equal(revisions, 1); assert.equal(await recovered.checkOnce(), false); }
    finally { await recovered.stop(); }
    item.revision!.running = false; // The admitted revision ended without producing a replacement candidate.
    const afterEmpty = reopen();
    try { assert.equal(await afterEmpty.checkOnce(), false); assert.equal(revisions, 1); assert.equal(reviews, 1); }
    finally { await afterEmpty.stop(); }
  } finally { released.resolve(); await checking; await initial.stop(); }
});

test("recovery respects admitted attempts, replacement limits and the actual replay plan", async () => {
  const cases = [
    { name: "replacement limit", round: 2, expected: false },
    { name: "running revision", running: true, expected: false },
    { name: "ended admitted revision", attempted: true, expected: false },
    { name: "protection kept alone", replay: [{ role: "protection", capture: "p", status: "kept" }], expected: false },
    { name: "protection unclear alone", replay: [{ role: "protection", capture: "p", status: "undetermined" }], expected: false },
    { name: "old plan source", replay: [{ role: "source", capture: "old", status: "not_corrected" }], expected: false },
    { name: "no held-out capture", replay: [{ role: "held_out", capture: null, status: "not_corrected" }], expected: false },
    { name: "current source exercised", replay: [{ role: "source", capture: "s", status: "not_corrected" }], expected: true },
    { name: "current protection regressed", replay: [{ role: "source", capture: "s", status: "not_replayed" }, { role: "protection", capture: "p", status: "regressed" }], expected: true, narrow: true },
  ];
  for (const scenario of cases) {
    let revised = 0, generated = 0; let objective: string | undefined;
    const item = { id: "proposal-controlled", source: "study-controlled", asset_id: "playbook-reader", parent_version: "parent", asset: { kind: "playbook" }, revision: { round: scenario.round ?? 0, running: scenario.running ?? false, attempted: scenario.attempted ?? false }, reviews: [{ reviewer: scenario.replay ? "replay judge" : "independent reviewer", passed: false, findings: [{ reasons: "Recorded failure." }] }], replays: scenario.replay ?? [] } as unknown as ProposalItem;
    const engine = { proposals: async () => [item], assetHistory: async () => ({ active: "parent" }), experience: async () => ({ transcript: { input: "Preserve this exact protection task." } }) } as unknown as EngineClient;
    const checks = new ProposalChecks(engine, scriptedModels(() => { generated++; throw new Error("No generation in recovery"); }), choice, async (_item, why) => { revised++; objective = why; return true; }, async () => { throw new Error("Do not replay a concluded failure"); }, async () => ({ sources: ["s"], held: null, protect: ["p"], grounded: true }), undefined, undefined, () => false);
    try {
      assert.equal(await checks.checkOnce(), scenario.expected, scenario.name);
      assert.equal(revised, scenario.expected ? 1 : 0, scenario.name); assert.equal(generated, 0);
      if (scenario.narrow) { assert.match(objective!, /Recorded failure/); assert.match(objective!, /narrow when the change applies/); assert.match(objective!, /Preserve this exact protection task/); }
    } finally { await checks.stop(); }
  }
});

test("a waiting replay or unavailable revision start cannot block another eligible candidate", async () => {
  for (const unavailable of [false, true]) {
    const candidate = (id: string) => ({ id, source: "study-controlled", asset_id: "playbook-reader", parent_version: "parent", asset: { kind: "playbook" }, revision: { round: 0, running: false, attempted: false }, reviews: [{ reviewer: "independent reviewer", passed: false, findings: [] }] }) as unknown as ProposalItem;
    const ready = candidate("ready"), waiting = candidate("waiting");
    if (!unavailable) { waiting.reviews[0]!.reviewer = "replay judge"; waiting.replays = [{ role: "source", capture: "s", status: "not_replayed", scope: "Original work cannot run by itself", reasons: "Wait for new evidence" }]; }
    const calls: string[] = [];
    const engine = { proposals: async () => [ready, waiting], assetHistory: async () => ({ active: "parent" }) } as unknown as EngineClient;
    const checks = new ProposalChecks(engine, scriptedModels(() => { throw new Error("No new review"); }), choice, async item => { calls.push(item.id); return item.id === "ready"; }, async () => { throw new Error("No new replay"); }, async () => ({ sources: ["s"], held: null, protect: [], grounded: true }), undefined, undefined, () => false);
    try { assert.equal(await checks.checkOnce(), true); assert.deepEqual(calls, unavailable ? ["waiting", "ready"] : ["ready"]); }
    finally { await checks.stop(); }
  }
});

test("an unavailable revision start waits without a busy continuation or a new review", async () => {
  let revised = 0;
  const item = { id: "proposal-controlled", source: "study-controlled", asset_id: "playbook-reader", parent_version: "parent", asset: { kind: "playbook" }, revision: { round: 0, running: false, attempted: false }, reviews: [{ reviewer: "independent reviewer", passed: false, findings: [] }] } as unknown as ProposalItem;
  const engine = { proposals: async () => [item], assetHistory: async () => ({ active: "parent" }) } as unknown as EngineClient;
  const checks = new ProposalChecks(engine, scriptedModels(() => { throw new Error("Do not rereview"); }), choice, async () => { revised++; return false; }, async () => { throw new Error("No replay"); }, async () => ({ sources: [], held: null, protect: [], grounded: true }), undefined, undefined, () => false);
  try { assert.equal(await checks.checkOnce(), false); assert.equal(revised, 1); }
  finally { await checks.stop(); }
});
