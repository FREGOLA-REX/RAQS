// Judging configurations on the regression cases (platform design §220): the reference, the A/A that measures the
// judge's noise, the cumulative check, each arm's assembly, what a run is scored on, and what cannot run as both arms.
// The runs and the judge are scripted; the record is a real Studio's.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import type { ExecutionSnapshot } from "../src/agent/documents.ts";
import { playbookText } from "../src/agents/roster.ts";
import { unitInstructions, type WorkStartInputs } from "../src/agent/work.ts";
import type { AssetItem, EngineClient, ProposalItem } from "../src/engine/client.ts";
import { adoptedAt, CuratorDoc, type Sample } from "../src/learning/curator.ts";
import { adoptionTimestampMs } from "../src/shared/learning.ts";
import { ACROSS, acceptable, casesOf, differing, Judgments, noiseOf, packageCases, planCases, scored, stablePoolIdentity, stoppingTupleOf } from "../src/learning/judgment.ts";
import { registerStoppingPlan, stoppingTupleKey } from "../src/learning/gain-stopping.ts";
import { PLANNER } from "../src/agent/planner.ts";
import { planPair, type PlanArm } from "../src/learning/replay.ts";
import { JUDGED } from "../src/learning/gate.ts";
import type { ReplayDependencies, SandboxResult } from "../src/learning/replay.ts";
import { withPlaybook } from "../src/studio.ts";
import { wilson } from "../src/learning/calibration.ts";
import { type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";
import { startGateway } from "../src/http/server.ts";

let fixture: Fixture;
before(async () => { fixture = await startEngine(); });
after(async () => { await fixture?.close(); });

test("a run is scored on the host's checks it passed and counted for what went wrong", () => {
  const base: SandboxResult = { process: "Read the review.", answer: "Verdict.", reads: [], limited: false };
  assert.deepEqual([scored({ ...base, unresolved: null }).hard, scored({ ...base, unresolved: null }).checks.references], [1, true]);
  assert.deepEqual([scored({ ...base, unresolved: "work:1/u1@2" }).hard, scored({ ...base, unresolved: "work:1/u1@2" }).checks.references], [0, false]);
  assert.deepEqual([scored(base).hard, scored(base).checks.references], [1, null], "not read is not checked, never counted as passed or failed");
  assert.deepEqual(scored({ ...base, process: "TOOL RESULT assets_read: <harness>\n[error] asset_grant: Only exact…\nTOOL RESULT x: [error] tool_refused: No.", refusedCalls: 2, reminders: 2 }).forbidden, { refused_call: 2, reference_reminder: 2 });
  assert.deepEqual(scored({ ...base, process: "Assistant prose quoting [error] fake_code: not a tool refusal.", refusedCalls: 0 }).forbidden, {}, "plain prose must not false-positive as a refused call");
});

test("the judge's noise is measured on identical work using conservative 95% Wilson upper bound, never taken as none", () => {
  const w08 = wilson(0, 8)[1];
  const n08 = noiseOf([0, 0, 0, 0, 0, 0, 0, 0], "j");
  assert.ok(Math.abs(n08.worse - w08 / 2) < 1e-12 && Math.abs(n08.better - w08 / 2) < 1e-12 && Math.abs(n08.same - (1 - w08)) < 1e-12);
  assert.deepEqual([n08.readings, n08.differ, n08.judge, n08.seen], [8, 0, "j", { worse: 0, better: 0 }]);
  const seen = noiseOf([0, 0, 1, 0, -1, 0, 0, 0], "j");
  const w28 = wilson(2, 8)[1];
  assert.ok(Math.abs(seen.worse - w28 / 2) < 1e-12 && Math.abs(seen.better - w28 / 2) < 1e-12);
  assert.deepEqual(noiseOf([0, 1], "j", { readings: 8, differ: 2 }).readings, 10, "an A/A adds to the earlier ones of the same judge");
  assert.equal(noiseOf([0, 1], "j", { readings: 8, differ: 2 }).differ, 3);
  // Worse and better are counted apart, so the symmetry the noise assumes can be checked (§300.3).
  assert.deepEqual(noiseOf([-1, 1, 1, 0], "j", { readings: 4, differ: 1, seen: { worse: 1, better: 0 } }).seen, { worse: 2, better: 2 });
});

const sample = (root: string, at: number, agent = "research-assistant", work_kind: Sample["work_kind"] = "delivery"): Sample => ({ root, conversation: "c", at, nodes: [agent], capture: `art-${root}`, replayable: [agent], agent, work_kind, source: "went_well" });

test("a judgment's cases are the newest regression cases that run again, as many as its runs allow", () => {
  const many = Array.from({ length: 50 }, (_, index) => sample(`r${index}`, index));
  const cases = casesOf([...many, { ...sample("old", -1), retired: { at: 1, reason: "Removed" } }]);
  assert.equal(cases.length, 40, "160 runs: two arms, two repeats each");
  assert.equal(cases[0]!.case, "r49");
  assert.deepEqual(cases[0], { case: "r49", family: "research-assistant:delivery", capture: "art-r49", node: "research-assistant" });
  // Up to half are improvement cases no study read, at their defect's step (§301); the rest work done well.
  const defect = (root: string, at: number, seen = false): Sample => ({ ...sample(root, at, "data-steward", "data_check"), replayable: ["data-steward"], source: "open_defect", defect: { what: "Used the stale fee schedule.", node: "data-steward", component: "hard" }, ...(seen ? { seen: { by: "study-1", at: 1 } } : {}) });
  const mixed = casesOf([...many, ...Array.from({ length: 30 }, (_, index) => defect(`d${index}`, index)), defect("read", 99, true)]);
  assert.deepEqual([mixed.length, mixed.filter((item) => item.defect).length, mixed.some((item) => item.case === "read")], [40, 20, false], "a case a study read accepts nothing");
  assert.deepEqual(mixed[0], { case: "d29", family: "data-steward:data_check", capture: "art-d29", node: "data-steward", defect: { what: "Used the stale fee schedule.", node: "data-steward", component: "hard" } });
  assert.equal(casesOf([...many, defect("d0", 0)]).filter((item) => !item.defect).length, 39, "fewer improvement cases leave the rest to work done well");
  assert.equal(casesOf(Array.from({ length: 50 }, (_, index) => defect(`d${index}`, index)), 320).length, 40, "the gain measurement's runs hold 40 improvement cases when work done well is short");
  assert.equal(casesOf([...many, defect("d0", 0)], 160, (item) => item.root !== "d0").filter((item) => item.defect).length, 0, "a defect not standing under the rules in force is no case");
  assert.deepEqual(differing({ a: { kind: "skill", version: "1" }, b: { kind: "memory_entry", version: "1" } }, { a: { kind: "skill", version: "2" }, b: { kind: "memory_entry", version: "1" } }), [{ id: "a", kind: "skill" }]);
});

test("the reference first, then an A/A that measures the judge's noise, then the configuration in force against the reference (§220)", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("Noted.")), "judgments");
  // The configuration: the Research Assistant's Playbook at v1, then at v2 once three changes are adopted.
  let playbook = "pb-v1";
  let entry = "ke-v1";
  let organization = "org-v1";
  let adopted: ProposalItem[] = [];
  const trials: { proposals: readonly string[]; versions: Readonly<Record<string, string | null>>; baseline?: string }[] = [];
  const asset = (id: string, version: string, kind: string): AssetItem => ({ id, version, parent: null, created: 1, asset: { kind, name: id, scope: "", content: {} } as unknown as AssetItem["asset"] });
  const capture = { transcript: { node: "research-assistant", input_count: 1, input: "What does stamp duty cost?", process: "Answered.", answer: "0.05% on sells.", execution: { model: { provider: "faux", modelId: "faux-1" }, thinking: "off", instructions: playbookText("Answer from the skill."), extensions: ["skills"], binding: { kind: "workspace", node: "research-assistant", mounts: ["skill-costs@s1"], toolsOff: [], routing: "Hand fee questions to the Data Steward." } } } };
  // The organization's two versions: its routing for fee questions (§304).
  const trees: Record<string, Record<string, unknown>> = { "org-v1": { "research-assistant": { parent: null, mounts: [], routing: "Hand fee questions to the Data Steward." } }, "org-v2": { "research-assistant": { parent: null, mounts: [], routing: "Hand fee questions to the Data Steward, with the trade dates." } } };
  const engine = {
    organization: async () => ({ version: organization, root: "research-assistant", nodes: [{ id: "research-assistant", name: "Research Assistant" }], skills: [], tree: { nodes: trees[organization] } }),
    assets: async (kind: string) => (kind === "playbook" ? [asset("playbook-research-assistant", playbook, "playbook")] : kind === "skill" ? [asset("skill-costs", "s2", "skill")] : kind === "memory_entry" ? [asset("memory-fees", entry, "memory_entry")] : kind === "organization" ? [asset("organization", organization, "organization")] : []),
    trial: async (proposals: readonly string[], versions: Readonly<Record<string, string | null>>, baseline?: string) => (trials.push({ proposals, versions, baseline }), `art-trial-${trials.length}`),
    assetHistory: async (id: string) => id === "organization" ? { id, active: organization, versions: Object.entries(trees).map(([version, nodes]) => ({ version, parent: null, created: 1, active: version === organization, asset: { content: { nodes } } })) } : ({ id: "playbook-research-assistant", active: playbook, versions: [{ version: "pb-v1", parent: null, created: 1, active: playbook === "pb-v1", asset: { content: { instructions: "Answer from the skill." } } }, { version: "pb-v2", parent: "pb-v1", created: 2, active: playbook === "pb-v2", asset: { content: { instructions: "Answer from the skill, citing it." } } }] }),
    proposals: async (kind: string) => (kind === "adopted" ? adopted : []),
    experience: async () => capture,
  } as unknown as EngineClient;
  const ran: ExecutionSnapshot[] = [];
  const models = { getModel: () => ({}), completeSimple: async () => ({ content: [{ type: "toolCall", name: "record_comparison", arguments: { worse: "neither", reasons: "Both give 0.05% on sells." } }] }) } as unknown as Models;
  const replays = (): ReplayDependencies => ({ engine: { ...engine, assets: async (kind: string) => (kind === "usercard" ? [] : engine.assets(kind)) } as unknown as EngineClient, models, judge: () => ({ provider: "faux", modelId: "faux-1", thinking: "off" }), sandbox: async (execution) => (ran.push(execution), { process: "Read the skill.", answer: "0.05% on sells.", reads: [], limited: false, unresolved: null, reminders: 0, conversation: "c9" }) });
  const judgments = new Judgments({ harness: studio.harness, engine, replays, place: withPlaybook, judge: () => "faux/faux-1@judges-v" });
  const doc = async () => (await studio.harness.snapshot(CuratorDoc, BG))!;
  try {
    await studio.harness.commit(async (tx) => { (await tx.doc(CuratorDoc)).samples = { r1: sample("r1", 2), r2: sample("r2", 1) }; }, BG);
    assert.equal(await judgments.checkOnce(), true);
    assert.deepEqual(Object.keys((await doc()).reference!.manifest).sort(), ["memory-fees", "organization", "playbook-research-assistant", "skill-costs"], "the reference: every asset in force, both layers");
    // The judge has no noise on record: the first judgment is an A/A, both arms the configuration in force.
    await judgments.checkOnce();
    const aa = Object.values((await doc()).judgments!)[0]!;
    assert.deepEqual([aa.kind, aa.cases.length, aa.arms.parent, aa.excluded], ["aa", 2, aa.arms.candidate, {}]);
    for (let round = 0; round < 5; round++) await judgments.checkOnce();
    const settled = (await doc()).judgments![aa.id]!;
    assert.equal(ran.length, 8, "two cases, two repeats, two arms");
    assert.deepEqual(ran[0]!.binding.mounts, ["skill-costs@s2"], "each arm mounts its configuration's skill version");
    assert.deepEqual(Object.values(settled.readings), [0, 0, 0, 0]);
    assert.deepEqual([settled.verdict?.verdict, settled.verdict?.calibrated, settled.spent], ["not_proven", false, 8]);
    const noise = (await doc()).noise!["faux/faux-1@judges-v"]!;
    const w04 = wilson(0, 4)[1];
    assert.ok(Math.abs(noise.worse - w04 / 2) < 1e-12 && Math.abs(noise.better - w04 / 2) < 1e-12 && noise.readings === 4, "four agreements use conservative 95% Wilson upper bound, kept for judgments after it");
    // The Learning page reads the reference, the judge's noise and the latest judgment.
    const gateway = await startGateway(studio, { port: 0 });
    try {
      const shown = (await (await fetch(`http://127.0.0.1:${gateway.port}/api/learning/protection`, { headers: { "x-raqs-token": gateway.token } })).json()) as { reference: { assets: number }; noise: { readings: number; differ: number }; latest: { kind: string; spent: number; verdict: { verdict: string; calibrated: boolean } } };
      assert.deepEqual([shown.reference.assets, shown.noise.readings, shown.latest.kind, shown.latest.spent, shown.latest.verdict.verdict, shown.latest.verdict.calibrated], [4, 4, "aa", 8, "not_proven", false]);
      assert.ok(Math.abs(shown.noise.differ - w04) < 1e-12);
    } finally { await gateway.close(); }
    // Four readings measure little: the judge's next judgment is another A/A, adding to its noise.
    await judgments.checkOnce();
    const again = Object.values((await doc()).judgments!).find((item) => item.settled === undefined)!;
    assert.equal(again.kind, "aa");
    for (let round = 0; round < 5; round++) await judgments.checkOnce();
    assert.equal((await doc()).noise!["faux/faux-1@judges-v"]!.readings, 8);
    // Taken as measured on enough work, and a week later, nothing is due before an adoption or 30 days.
    await studio.harness.commit(async (tx) => { const curator = await tx.doc(CuratorDoc); curator.noise = { "faux/faux-1@judges-v": { ...curator.noise!["faux/faux-1@judges-v"]!, readings: 24, differ: 0 } }; for (const item of Object.values(curator.judgments ?? {})) item.started -= 8 * 86_400_000; }, BG);
    assert.equal(await judgments.checkOnce(), false);
    // Three changes adopted: the Playbook in force moves to v2, and the configuration is judged against the reference.
    playbook = "pb-v2";
    const nowSec = Date.now() / 1000;
    adopted = Array.from({ length: 3 }, (_, index) => ({
      id: `p${index}`,
      asset_id: `asset-${index}`,
      candidate_version: `v-${index}`,
      created: nowSec,
      adopted_at: nowSec,
      activated_at: nowSec,
      timing_basis: "recorded",
    } as unknown as ProposalItem));
    ran.length = 0;
    await judgments.checkOnce();
    const cumulative = Object.values((await doc()).judgments!).find((item) => item.kind === "cumulative")!;
    assert.deepEqual([cumulative.arms.parent["playbook-research-assistant"]?.version, cumulative.arms.candidate["playbook-research-assistant"]?.version], ["pb-v1", "pb-v2"]);
    await judgments.checkOnce();
    assert.deepEqual(ran.map((execution) => execution.instructions), [playbookText("Answer from the skill."), playbookText("Answer from the skill, citing it.")], "each arm reads its own version of the Playbook");
    for (let round = 0; round < 5; round++) await judgments.checkOnce();
    const judged = (await doc()).judgments![cumulative.id]!;
    assert.deepEqual([judged.verdict?.verdict, judged.verdict?.calibrated], ["not_proven", true], "held to the A/A's noise, and nothing worse");
    // A configuration that differs in a memory entry runs as both arms: each reads its own version (§302).
    entry = "ke-v2";
    const nowSec2 = Date.now() / 1000;
    adopted = [...adopted, ...adopted.map((item, idx) => ({ ...item, id: `${item.id}b`, candidate_version: `v2-${idx}`, adopted_at: nowSec2, activated_at: nowSec2 }))];
    const age = async () => await studio.harness.commit(async (tx) => { const curator = await tx.doc(CuratorDoc); for (const item of Object.values(curator.judgments ?? {})) item.started -= 8 * 86_400_000; }, BG);
    await age();
    ran.length = 0;
    await judgments.checkOnce();
    const placed = Object.values((await doc()).judgments!).find((item) => item.settled === undefined)!;
    assert.deepEqual(placed.excluded, {});
    await judgments.checkOnce();
    const common = `art-trial-${trials.length - 2}`;
    assert.deepEqual(trials.slice(-2), [
      { proposals: [], versions: { "skill-costs": "s2", "memory-fees": "ke-v1" }, baseline: common },
      { proposals: [], versions: { "skill-costs": "s2" }, baseline: common },
    ], "both arms use the same frozen catalog with the reference memory version overridden");
    assert.deepEqual([ran[0]!.binding.preview, ran[1]!.binding.preview], [`art-trial-${trials.length - 1}`, `art-trial-${trials.length}`]);
    for (let round = 0; round < 5; round++) await judgments.checkOnce();
    // One that differs in the organization runs as both arms too (§304): each step reads its own organization's routing,
    // and recall its readers.
    organization = "org-v2";
    const nowSec3 = Date.now() / 1000;
    adopted = [...adopted, ...adopted.map((item, idx) => ({ ...item, id: `${item.id}c`, candidate_version: `v3-${idx}`, adopted_at: nowSec3, activated_at: nowSec3 }))];
    await age();
    ran.length = 0;
    await judgments.checkOnce();
    const organized = Object.values((await doc()).judgments!).find((item) => item.settled === undefined)!;
    assert.deepEqual(organized.excluded, {});
    await judgments.checkOnce();
    assert.deepEqual([ran[0]!.binding.routing, ran[1]!.binding.routing], ["Hand fee questions to the Data Steward.", "Hand fee questions to the Data Steward, with the trade dates."], "each arm routes as its organization does");
    assert.deepEqual(trials.at(-2)?.versions.organization, "org-v1", "and the reference arm's recall reads its organization");
  } finally { await studio.close(); }
});

test("cases kept before §216 learn which of their steps run again before a judgment chooses its cases", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("Noted.")), "judgments-legacy");
  const capture = { transcript: { node: "research-assistant", input_count: 1, input: "What does stamp duty cost?", process: "Answered.", answer: "0.05% on sells.", execution: { model: { provider: "faux", modelId: "faux-1" }, thinking: "off", instructions: "", extensions: ["skills"], binding: { kind: "workspace", node: "research-assistant", mounts: [], toolsOff: [] } } } };
  const engine = { assets: async () => [], proposals: async () => [], experience: async (ref: string) => (ref === "art-old" ? capture : { transcript: { node: "research-assistant", input_count: 2, process: "", answer: "" } }), proposalEvidence: async () => [] } as unknown as EngineClient;
  const judgments = new Judgments({ harness: studio.harness, engine, replays: () => { throw new Error("nothing runs here"); }, place: withPlaybook, judge: () => "j" });
  try {
    const legacy = ({ root: "old", conversation: "c", at: 1, nodes: ["research-assistant"], capture: "art-old" }) as Sample;
    await studio.harness.commit(async (tx) => { const curator = await tx.doc(CuratorDoc); curator.samples = { old: legacy, later: { ...legacy, root: "later", capture: "art-later" } }; curator.reference = { manifest: {}, at: 1, by: "platform", reason: "Test." }; }, BG);
    assert.equal(await judgments.checkOnce(), true);
    const samples = (await studio.harness.snapshot(CuratorDoc, BG))!.samples!;
    assert.deepEqual(samples.old!.replayable, ["research-assistant"]);
    assert.deepEqual([samples.later!.replayable, samples.later!.retired?.reason], [[], "No step of it runs again by itself from its capture."]);
  } finally { await studio.close(); }
});

test("defects read before §301 become improvement cases where their step runs again, a studied one search material", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("Noted.")), "judgments-backfill");
  const capture = { transcript: { node: "research-assistant", input_count: 1, input: "What does stamp duty cost?", process: "Answered.", answer: "0.1% on sells.", execution: { model: { provider: "faux", modelId: "faux-1" }, thinking: "off", instructions: "", extensions: ["skills"], binding: { kind: "workspace", node: "research-assistant", mounts: [], toolsOff: [] } } } };
  const engine = { assets: async () => [], proposals: async () => [], experience: async (ref: string) => (ref === "art-cut" ? { transcript: { node: "research-assistant", input_count: 2, process: "", answer: "" } } : capture), proposalEvidence: async () => [] } as unknown as EngineClient;
  const judgments = new Judgments({ harness: studio.harness, engine, replays: () => { throw new Error("nothing runs here"); }, place: withPlaybook, judge: () => "j", ruler: () => new Set(["faux/faux-1@now"]) });
  const signal = (root: string, extra: Record<string, unknown> = {}) => ({ root, conversation: "c", title: "t", key: root, at: 5, evaluator: "faux/faux-1@now", component: "hard", severity: "major", evidence: "answer", node: "research-assistant", layer: "member", quote: "0.1% on sells.", what: "Quoted the rate before the cut.", reasons: "r", focus: "f", capture: `art-${root}`, bind: { assets: [], created: [], studies: [] }, work_kind: "lookup", ...extra });
  try {
    await studio.harness.commit(async (tx) => {
      const curator = await tx.doc(CuratorDoc);
      curator.reference = { manifest: {}, at: 1, by: "platform", reason: "Test." };
      curator.signals = { fixed: signal("fixed", { redo: "fixed" }), open: signal("open", { leg: "leg-1" }), vague: (({ quote: _quote, ...rest }) => rest)(signal("vague")), cut: signal("cut"), stale: signal("stale", { evaluator: "faux/faux-1@before" }), said: signal("said", { evaluator: "faux/faux-1@before" }) } as never;
      curator.judged = { fixed: { trigger: "feedback" }, open: { trigger: "check" }, stale: { trigger: "check" }, said: { trigger: "feedback" } } as never;
    }, BG);
    assert.equal(await judgments.checkOnce(), true);
    const doc = (await studio.harness.snapshot(CuratorDoc, BG))!;
    assert.deepEqual([doc.samples!.fixed!.source, doc.samples!.fixed!.seen, doc.samples!.fixed!.defect], ["fixed_after_feedback", undefined, { what: "Quoted the rate before the cut.", node: "research-assistant", component: "hard", quote: "0.1% on sells.", evaluator: "faux/faux-1@now" }]);
    assert.deepEqual([doc.samples!.open!.source, doc.samples!.open!.seen?.by], ["open_defect", "leg-1"], "a study read it: search material");
    assert.deepEqual([doc.samples!.vague, doc.samples!.cut], [undefined, undefined], "no quoted step or mechanism, or no step that runs again by itself: no case");
    assert.deepEqual([...doc.backfilled!].sort(), ["cut", "fixed", "open", "said"], "each defect with a quoted step looked at once");
    // A defect read under rules since changed waits for its request to be read anew (§218); the user's own feedback stands.
    assert.deepEqual([doc.samples!.stale, doc.samples!.said?.source], [undefined, "open_defect"]);
    assert.equal(doc.samples!.fixed!.defect!.evaluator, "faux/faux-1@now", "the case keeps the ruler its defect was read under");
  } finally { await studio.close(); }
});

test("the cumulative protection runs in learning's idle rounds when it is on, and not at all when it is off (§220)", async () => {
  for (const value of ["on", "off"] as const) {
    const studio = await openStudio(fixture, scriptedModels(() => say("Noted.")), `judgments-switch-${value}`, { switches: { cumulative_protection: value } });
    try {
      for (let round = 0; round < 3 && (await studio.curator.checkOnce()); round++);
      const reference = (await studio.harness.snapshot(CuratorDoc, BG))?.reference;
      assert.equal(Boolean(reference), value === "on", `cumulative_protection ${value}`);
    } finally { await studio.close(); }
  }
});

test("an improvement case is read against its defect in both arms, and the improvement judged pooled (§301)", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("Noted.")), "judgments-improve");
  await studio.engine.installAsset("skill-judgment-stamp-duty", { kind: "skill", name: "Judgment stamp duty", scope: "Review the applicable fee rate", content: { instructions: "Check the sell stamp duty for the trade date." } }, null, "Stage the fee-review policy for the test");
  const capture = { transcript: { node: "research-assistant", input_count: 1, input: "What does stamp duty cost?", process: "Answered.", answer: "0.1% on sells.", execution: { model: { provider: "faux", modelId: "faux-1" }, thinking: "off", instructions: "", extensions: ["skills"], binding: { kind: "workspace", node: "research-assistant", mounts: [], toolsOff: [] } } } };
  const engine = { assets: studio.engine.assets.bind(studio.engine), assetHistory: async () => undefined, proposals: async () => [], experience: async () => capture, trial: studio.engine.trial.bind(studio.engine), organization: studio.engine.organization.bind(studio.engine) } as unknown as EngineClient;
  // The parent still quotes the old rate; the candidate the current one. The judge says which answer has the defect.
  let calls = 0;
  const prompts: string[] = [];
  const models = {
    getModel: () => ({}),
    completeSimple: async (_model: unknown, context: { systemPrompt: string; messages: { content: string }[] }) => {
      prompts.push(context.systemPrompt);
      const text = context.messages[0]!.content;
      const has = (label: string) => (text.split(label)[1]!.split("Answer 2:")[0]!.includes("0.1%") ? "yes" : "no");
      return { content: [{ type: "toolCall", name: "record_replay", arguments: { first: has("Answer 1:"), second: has("Answer 2:"), worse: "neither", reasons: "Only the rate differs." } }] };
    },
  } as unknown as Models;
  const replays = (): ReplayDependencies => ({ engine: { ...engine, assets: async (kind: string) => (kind === "usercard" ? [] : engine.assets(kind)) } as unknown as EngineClient, models, judge: () => ({ provider: "faux", modelId: "faux-1", thinking: "off" }), sandbox: async () => ({ process: "Read the skill.", answer: calls++ % 2 ? "0.05% on sells." : "0.1% on sells.", reads: [], limited: false, unresolved: null, reminders: 0, conversation: "c9" }) });
  const judgments = new Judgments({ harness: studio.harness, engine, replays, place: withPlaybook, judge: () => "faux/faux-1@judges-v" });
  const doc = async () => (await studio.harness.snapshot(CuratorDoc, BG))!;
  try {
    const kept: Sample = { root: "d1", conversation: "c", at: 2, nodes: ["research-assistant"], capture: "art-d1", replayable: ["research-assistant"], agent: "research-assistant", work_kind: "lookup", source: "open_defect", defect: { what: "Quoted the stamp duty rate before the cut.", node: "research-assistant", component: "hard", quote: "0.1% on sells." } };
    await studio.harness.commit(async (tx) => { (await tx.doc(CuratorDoc)).samples = { d1: kept }; }, BG);
    for (let round = 0; round < 5; round++) await judgments.checkOnce();
    const settled = Object.values((await doc()).judgments!)[0]!;
    assert.ok(prompts.every((prompt) => prompt.startsWith("You judge two answers to the same task in two parts.")), "the replay shortfall judge, unchanged");
    assert.deepEqual([settled.runs["d1|parent|1"], settled.runs["d1|candidate|1"]].map((item) => (item && "fixed" in item ? item.fixed : undefined)), [0, 1], "the parent still has the defect, the candidate not");
    assert.deepEqual([settled.verdict?.improvement?.cases, settled.verdict?.improvement?.fixed, settled.verdict?.verdict], [1, 1, "not_proven"], "one case shows a fix and claims none");
    assert.match(settled.verdict!.reasons[0]!, /^1 improvement case was measured; a gain is claimed on 20 at the least\.$/);
  } finally { await studio.close(); }
});

test("a package is judged on its agent's work its study did not read, with the work it read as checks only (§302)", () => {
  const defect = (root: string, at: number, node = "data-steward", seen?: string): Sample => ({ ...sample(root, at, node, "data_check"), replayable: [node], source: "open_defect", defect: { what: "Used the stale fee schedule.", node, component: "hard" }, ...(seen ? { seen: { by: seen, at: 1 } } : {}) });
  const samples = [
    ...Array.from({ length: 30 }, (_, index) => defect(`d${index}`, index)),
    defect("other", 50, "research-assistant"),
    defect("read", 51),
    ...Array.from({ length: 8 }, (_, index) => defect(`s${index}`, 60 + index, "data-steward", "study-pkg")),
    ...Array.from({ length: 30 }, (_, index) => sample(`w${index}`, index, "data-steward", "data_check")),
    sample("elsewhere", 70),
    sample("contrast", 71, "data-steward", "data_check"),
  ];
  const cases = packageCases(samples, "data-steward", "study-pkg", new Set(["read", "contrast"]));
  const kinds = (search: boolean, improvement: boolean) => cases.filter((item) => Boolean(item.search) === search && Boolean(item.defect) === improvement);
  assert.equal(cases.length, 40, "160 runs");
  assert.deepEqual([kinds(true, true).length, kinds(false, true).length, kinds(false, false).length], [5, 17, 18], "five checks it read, half the rest improvement cases, the rest work done well");
  assert.ok(cases.every((item) => item.node === "data-steward"), "every case at the package's agent");
  assert.ok(!cases.some((item) => ["read", "contrast", "other", "elsewhere"].includes(item.case)), "nothing the study read, and nothing of another agent");
  assert.ok(kinds(true, true).every((item) => item.case.startsWith("s")), "the checks are the cases its own study read");
  // A skill the package changes that other agents read: their work done well runs too, at their own steps.
  const shared = packageCases([...samples, sample("r1", 80, "report-reader", "report_reading"), sample("r2", 81, "report-reader", "report_reading"), sample("r3", 82, "report-reader", "report_reading")], "data-steward", "study-pkg", new Set(["read", "contrast"]), 160, undefined, ["data-steward", "report-reader"]);
  const theirs = shared.filter((item) => item.node === "report-reader");
  assert.deepEqual([shared.length, theirs.map((item) => item.case)], [40, ["r3", "r2"]], "two of each other reader's newest, within the same 160 runs");
  assert.ok(theirs.every((item) => !item.defect && !item.search), "kept to work done well, counted like the package agent's own");
});

test("a package's candidates run in place in one arm, its verdict goes on each, and it is withdrawn when revised in shadow (§302)", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("Noted.")), "judgments-package");
  const asset = (id: string, version: string, kind: string): AssetItem => ({ id, version, parent: null, created: 1, asset: { kind, name: id, scope: "", content: {} } as unknown as AssetItem["asset"] });
  const capture = { transcript: { node: "data-steward", input_count: 1, input: "Which fee schedule applies?", process: "Answered.", answer: "The 2022 schedule.", execution: { model: { provider: "faux", modelId: "faux-1" }, thinking: "off", instructions: playbookText("Check the data first."), extensions: ["skills"], binding: { kind: "workspace", node: "data-steward", mounts: [], toolsOff: [] } } } };
  const joint = { id: "revision:study-pkg", kind: "revision", members: [] as string[], shadow: true } as const;
  // As the engine holds them: being prepared until the task set judged them (§302, §303).
  const member = (id: string, asset_id: string, kind: string, content: Record<string, unknown>, others: string[]) => ({ id, source: "study-pkg", asset_id, candidate_version: `${id}-v`, parent_version: null, asset: { kind, name: asset_id, scope: "", content }, reviews: [{ artifact_id: "r", reviewer: "independent reviewer faux/faux-1", passed: true, findings: [] }], revision: { round: 0 }, standing: "preparing", created: 1, joint: { ...joint, members: others } }) as unknown as ProposalItem;
  // The entry was revised after its review: it comes from the study that revised it, and stays in the package (synth302).
  const drafts = [member("p-playbook", "playbook-data-steward", "playbook", { instructions: "Check the data first, and the fee schedule's date." }, ["p-entry"]), { ...member("p-entry", "memory-fee-date", "memory_entry", { text: "The fee schedule changed on 2023-08-28.", type: "fact", reader: { scope: "agent", owner: "data-steward" } }, ["p-playbook"]), source: "study-revised" } as ProposalItem];
  const reviewed: { id: string; reviewer: string; passed: boolean }[] = [];
  const withdrawn: string[] = [];
  const trials: { proposals: readonly string[]; versions: Readonly<Record<string, string | null>>; baseline?: string }[] = [];
  const engine = {
    assets: async (kind: string) => (kind === "playbook" ? [asset("playbook-data-steward", "pb-1", "playbook")] : []),
    organization: async () => ({ version: null, nodes: [], tree: { nodes: {} } }),
    assetHistory: async () => ({ id: "playbook-data-steward", active: "pb-1", versions: [{ version: "pb-1", parent: null, created: 1, active: true, asset: { content: { instructions: "Check the data first." } } }] }),
    proposals: async (state: string) => (state === "draft" ? drafts : []),
    brief: async (study: string) => (study === "study-pkg" ? { request: { package: { node: "data-steward", revision: 1, edits: 12, shadow: true } } } : { request: { revises: ["p-entry-0"] } }),
    experience: async () => capture,
    trial: async (proposals: readonly string[], versions: Readonly<Record<string, string | null>>, baseline?: string) => (trials.push({ proposals, versions, baseline }), baseline ? "art-trial-pkg" : "art-baseline-pkg"),
    reviewProposal: async (id: string, body: { reviewer: string; passed: boolean }) => {
      reviewed.push({ id, reviewer: body.reviewer, passed: body.passed });
      const item = drafts.find((draft) => draft.id === id) as unknown as { standing: string } | undefined;
      if (item && body.reviewer === JUDGED) item.standing = body.passed ? "waiting" : "not_offered";
      return "art-review";
    },
    withdrawJoint: async (id: string) => (withdrawn.push(id), drafts.map((item) => item.id)),
  } as unknown as EngineClient;
  const ran: ExecutionSnapshot[] = [];
  const has = (text: string, label: string) => (text.split(label)[1]!.split("Answer 2:")[0]!.includes("2022") ? "yes" : "no");
  const models = { getModel: () => ({}), completeSimple: async (_model: unknown, context: { messages: { content: string }[] }) => ({ content: [{ type: "toolCall", name: "record_replay", arguments: { first: has(context.messages[0]!.content, "Answer 1:"), second: has(context.messages[0]!.content, "Answer 2:"), worse: "neither", reasons: "Only the schedule differs." } }] }) } as unknown as Models;
  const replays = (): ReplayDependencies => ({ engine: { ...engine, assets: async (kind: string) => (kind === "usercard" ? [] : engine.assets(kind)) } as unknown as EngineClient, models, judge: () => ({ provider: "faux", modelId: "faux-1", thinking: "off" }), sandbox: async (execution) => {
    ran.push(execution);
    const candidate = execution.binding.preview === "art-trial-pkg";
    return { process: "Read the data.", answer: candidate ? "The 2023 schedule." : "The 2022 schedule.", reads: [], limited: false, unresolved: null, reminders: 0, conversation: "c9", cost: { ms: candidate ? 1200 : 1000, calls: 2, tools: 1 } };
  } });
  const judgments = new Judgments({ harness: studio.harness, engine, replays, place: withPlaybook, judge: () => "faux/faux-1@judges-v", cumulative: () => false });
  const doc = async () => (await studio.harness.snapshot(CuratorDoc, BG))!;
  try {
    const defect = (root: string, seen?: string): Sample => ({ root, conversation: "c", at: 2, nodes: ["data-steward"], capture: `art-${root}`, replayable: ["data-steward"], agent: "data-steward", work_kind: "data_check", source: "open_defect", defect: { what: "Used the fee schedule from before it changed.", node: "data-steward", component: "hard" }, ...(seen ? { seen: { by: seen, at: 1 } } : {}) });
    await studio.harness.commit(async (tx) => {
      const curator = await tx.doc(CuratorDoc);
      curator.reference = { manifest: {}, at: 1, by: "platform", reason: "test" };
      curator.noise = { "faux/faux-1@judges-v": { ...noiseOf(Array(24).fill(0), "faux/faux-1@judges-v"), cost: { cases: 10, sum: 0, sumsq: 0.1 } } };
      curator.samples = { a1: defect("a1"), a2: defect("a2"), s1: defect("s1", "study-pkg"), r1: defect("r1") };
      curator.legs = { "study-pkg": { group: "package:data-steward", roots: ["r1"], held: null, protect: [], started: 1, settled: 2, outcome: "proposed", grounded: true, mechanisms: ["m-fee"], package: { node: "data-steward", revision: 1, shadow: true } } };
    }, BG);
    await judgments.checkOnce();
    const opened = Object.values((await doc()).judgments!)[0]!;
    assert.deepEqual([opened.kind, opened.package?.members, opened.arms.proposals, opened.cases.map((item) => [item.case, Boolean(item.search)])], ["package", ["p-entry", "p-playbook"], ["p-entry", "p-playbook"], [["a1", false], ["a2", false], ["s1", true]]], "its D_accept cases, and the case its study read as a check; never the root it read");
    for (let round = 0; round < 8; round++) await judgments.checkOnce();
    const [parent, candidate] = ran;
    assert.deepEqual([parent!.instructions, candidate!.instructions], [playbookText("Check the data first."), playbookText("Check the data first, and the fee schedule's date.")], "the candidate arm reads the package's Playbook");
    assert.deepEqual([parent!.binding.preview, candidate!.binding.preview, trials[1]], ["art-baseline-pkg", "art-trial-pkg", { proposals: ["p-entry", "p-playbook"], versions: {}, baseline: "art-baseline-pkg" }], "the candidate's memory overlays the baseline both arms read");
    const settled = (await doc()).judgments![opened.id]!;
    assert.deepEqual([settled.verdict?.improvement?.cases, settled.verdict?.improvement?.fixed, settled.agreement], [2, 1, { search: 1, accept: 1, agree: true }], "the checks agree with the cases it did not read");
    assert.ok(settled.verdict?.cost && Math.abs(settled.verdict.cost.change! - Math.log(1.2)) < 1e-12, "the time ratio is kept");
    assert.deepEqual(reviewed, [{ id: "p-entry", reviewer: JUDGED, passed: false }, { id: "p-playbook", reviewer: JUDGED, passed: false }], "not_proven fails closed with passed: false (C4-TDD-RSI-02)");
    assert.deepEqual(withdrawn, ["revision:study-pkg"], "measured in shadow, it leaves the queue unoffered");
    const after = await doc();
    assert.deepEqual([after.samples!.a1!.seen, after.samples!.a2!.seen, after.samples!.s1!.seen?.by, after.samples!.r1!.seen], [undefined, undefined, "study-pkg", undefined]);
    assert.deepEqual(acceptable(Object.values(after.samples!)).map(item => item.root).sort(), ["a1", "a2", "r1"], "shadow settlement leaves the same D_accept cases available");
    assert.equal(after.legs!["study-pkg"]!.package?.verdict?.verdict, settled.verdict?.verdict, "the verdict is kept for the next revision");
  } finally { await studio.close(); }
});

test("a change to how members work together is judged on planned requests run whole, the improvement ones first (§304)", () => {
  const sample = (root: string, at: number, nodes: string[], source: Sample["source"], extra: Partial<Sample> = {}): Sample => ({ root, conversation: "c", at, nodes, capture: `art-${root}`, replayable: [], agent: "research-assistant", work_kind: "other", source, ...extra });
  const samples = [
    sample("planned-old", 1, ["research-assistant", PLANNER], "went_well"),
    sample("planned-new", 5, ["research-assistant", PLANNER, "data-steward"], "went_well"),
    sample("planned-slip", 3, ["research-assistant", PLANNER], "open_defect", { defect: { what: "The coverage was lost at the handoff.", node: "research-assistant>data-steward", component: "proc" } }),
    sample("planned-read", 6, ["research-assistant", PLANNER], "went_well"),
    sample("alone", 7, ["research-assistant"], "went_well"),
  ];
  const cases = planCases(samples, new Set(["planned-read"]), 3);
  assert.deepEqual(cases.map((item) => item.case), ["planned-slip", "planned-new", "planned-old"], "its slip first, then planned work done well, newest first; never work its study read nor unplanned work");
  assert.ok(cases.every((item) => item.plan && item.family === ACROSS));
  assert.equal(cases[0]!.defect?.what, "The coverage was lost at the handoff.");
});

test("a consolidation that changes the organization runs planned requests whole and each step under its arm's organization (§304)", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("Noted.")), "judgments-group");
  const asset = (id: string, version: string, kind: string): AssetItem => ({ id, version, parent: null, created: 1, asset: { kind, name: id, scope: "", content: {} } as unknown as AssetItem["asset"] });
  const HANDS_BACK = "What your final answer hands back, as the organization asks of this line:";
  const step = { transcript: { node: "data-steward", input_count: 1, input: "Check the index members.", process: "Checked.", answer: "Members checked.", execution: { model: { provider: "faux", modelId: "faux-1" }, thinking: "off", instructions: `Check data.\n\n${HANDS_BACK} The data.`, extensions: ["skills"], binding: { kind: "workspace", node: "data-steward", mounts: [], toolsOff: [] } } } };
  const planned = { transcript: { node: "research-assistant", input_count: 1, input: "Compare two signals.", process: "Planned.", answer: "Compared.", planner: [{ plan: "plan-1", _original: { input: "Compare two signals." }, position: { caller: "research-assistant", reports: ["data-steward"], helpers: [], skills: [], topologies: [], studies: true }, execution: step.transcript.execution }] } };
  const tree = (returns: string) => ({ nodes: { "research-assistant": { parent: null, mounts: [] }, "data-steward": { parent: "research-assistant", mounts: [], handoff: { brief: "The members to check.", returns } } } });
  const joint = { id: "revision:study-con#1764241200000", kind: "revision", members: [] as string[] } as const;
  const member = (id: string, asset_id: string, kind: string, content: Record<string, unknown>, others: string[]) => ({ id, source: "study-con", asset_id, candidate_version: `${id}-v`, parent_version: "org-1", asset: { kind, name: asset_id, scope: "", content }, reviews: [{ artifact_id: "r", reviewer: "independent reviewer faux/faux-1", passed: true, findings: [] }], revision: { round: 0 }, standing: "preparing", created: 1, joint: { ...joint, members: others } }) as unknown as ProposalItem;
  const drafts = [
    { ...member("p-org", "organization", "organization", tree("The data, and how many members could not be checked."), ["p-method"]), parent: { kind: "organization", content: tree("The data.") } } as unknown as ProposalItem,
    member("p-method", "memory-check-first", "memory_entry", { text: "Before a comparison: have the members checked first.", type: "method", requires: ["a member that owns data checks"], reader: { scope: "organization", owner: "" } }, ["p-org"]),
  ];
  const reviewed: string[] = [];
  const engine = {
    assets: async (kind: string) => (kind === "organization" ? [asset("organization", "org-1", "organization")] : []),
    organization: async () => ({ version: "org-1", root: "research-assistant", nodes: [{ id: "research-assistant", name: "Research Assistant" }, { id: "data-steward", name: "Data Steward" }], skills: [], tree: tree("The data.") }),
    workFactReaders: async () => ({}),
    proposals: async (state: string) => (state === "draft" ? drafts : []),
    brief: async (study: string) => {
      assert.equal(study, "study-con");
      return { request: { package: { kind: "consolidation", revision: 1, edits: 12 } } };
    },
    experience: async (ref: string) => (ref === "art-plan" ? planned : step),
    trial: async () => "art-trial-con",
    reviewProposal: async (id: string) => (reviewed.push(id), "art-review"),
    withdrawJoint: async () => [],
  } as unknown as EngineClient;
  const ran: ExecutionSnapshot[] = [];
  const dressed: { label: string; instructions: string; preview?: string }[] = [];
  const models = { getModel: () => ({}), completeSimple: async () => ({ content: [{ type: "toolCall", name: "record_comparison", arguments: { worse: "neither", reasons: "Alike." } }] }) } as unknown as Models;
  const replays = (): ReplayDependencies => ({
    engine: { ...engine, assets: async (kind: string) => (kind === "usercard" ? [] : engine.assets(kind)) } as unknown as EngineClient,
    models,
    judge: () => ({ provider: "faux", modelId: "faux-1", thinking: "off" }),
    sandbox: async (execution) => (ran.push(execution), { process: "Checked.", answer: "Members checked.", reads: [], limited: false, unresolved: null, reminders: 0, conversation: "c9" }),
    planner: async (_record, _plan, execution, _input, _planning, arms: readonly [PlanArm, PlanArm]) => {
      for (const arm of arms) { const made = await arm.dress!(execution, "data-steward"); dressed.push({ label: arm.label!.split("/").at(-2)!, instructions: made.instructions, ...(made.binding.preview ? { preview: made.binding.preview } : {}) }); }
      return { value: { before: { answer: "Compared.", process: "Planned; ran the check; combined.", cost: { ms: 9000, calls: 6, tools: 4, tokens: 1200 } }, after: { answer: "Compared, with the coverage.", process: "Planned; ran the check; combined.", cost: { ms: 12000, calls: 8, tools: 5, tokens: 1500 } }, runs: 6 } };
    },
  });
  const judgments = new Judgments({ harness: studio.harness, engine, replays, place: withPlaybook, judge: () => "faux/faux-1@judges-v", cumulative: () => false });
  const doc = async () => (await studio.harness.snapshot(CuratorDoc, BG))!;
  try {
    const well = (root: string, nodes: string[], capture: string, replayable: string[]): Sample => ({ root, conversation: "c", at: 2, nodes, capture, replayable, agent: nodes[0]!, work_kind: "data_check", source: "went_well" });
    await studio.harness.commit(async (tx) => {
      const curator = await tx.doc(CuratorDoc);
      curator.reference = { manifest: {}, at: 1, by: "platform", reason: "test" };
      curator.noise = { "faux/faux-1@judges-v": { ...noiseOf(Array(24).fill(0), "faux/faux-1@judges-v"), cost: { cases: 10, sum: 0, sumsq: 0.1 } } };
      curator.samples = { p1: well("p1", ["research-assistant", PLANNER, "data-steward"], "art-plan", []), s1: well("s1", ["data-steward"], "art-step", ["data-steward"]) };
      curator.legs = { "study-con": { group: "consolidation", roots: [], held: null, protect: [], started: 1, settled: 2, outcome: "proposed", grounded: true, package: { kind: "consolidation", node: "", revision: 1 } } };
    }, BG);
    await judgments.checkOnce();
    const opened = Object.values((await doc()).judgments!)[0]!;
    assert.equal(opened.package?.joint, joint.id, "adoption keeps the split package identity");
    assert.deepEqual(opened.cases.map((item) => [item.case, Boolean(item.plan), item.family === ACROSS]), [["p1", true, true], ["s1", false, false]], "the planned request whole first, then the step of the agent whose line changed");
    for (let round = 0; round < 6; round++) await judgments.checkOnce();
    assert.deepEqual(dressed.slice(0, 2).map((item) => [item.label, item.instructions.split(HANDS_BACK)[1]?.trim()]), [["parent", "The data."], ["candidate", "The data, and how many members could not be checked."]], "every agent of the whole request runs under its arm's organization");
    assert.equal(dressed[1]!.preview, "art-trial-con", "and reads the package's method entry through the trial");
    const [parent, candidate] = ran;
    assert.deepEqual([parent!.instructions.split(HANDS_BACK)[1]?.trim(), candidate!.instructions.split(HANDS_BACK)[1]?.trim()], ["The data.", "The data, and how many members could not be checked."], "a step case too");
    const settled = (await doc()).judgments![opened.id]!;
    assert.ok(settled.settled, "it settles");
    assert.equal(settled.runs["p1|parent|1"] && !("failed" in settled.runs["p1|parent|1"]!) ? settled.runs["p1|parent|1"]!.answer : undefined, "Compared.");
    // A whole request's cost is kept like a step's, so the package's cost rule holds it too (§305's L2).
    const whole = settled.runs["p1|candidate|1"];
    assert.deepEqual(whole && !("failed" in whole) ? whole.cost : undefined, { ms: 12000, calls: 8, tools: 5, tokens: 1500 });
    assert.ok(settled.spent >= 6 * 2 + 2 * 2, "a whole request costs what its pair reserved");
    assert.deepEqual(reviewed.sort(), ["p-method", "p-org"]);
  } finally { await studio.close(); }
});

test("a replayed Work step runs as its arm holds it: its agent's Playbook, the line's hand-back and the unit's instructions agree, and an arm that changes nothing leaves it as captured (§305)", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("Noted.")), "judgments-step");
  const tree = (returns: string) => ({ "research-assistant": { parent: null, mounts: [] }, "agent-reader": { parent: "research-assistant", mounts: [], handoff: { brief: "The report.", returns } } });
  const engine = {
    assets: async (kind: string) => (kind === "organization" ? [{ id: "organization", version: "org-1", parent: null, created: 1, asset: { kind: "organization", name: "organization", scope: "", content: {} } }] : []),
    organization: async () => ({ version: "org-1", root: "research-assistant", nodes: [{ id: "agent-reader", name: "Report Reader" }], skills: [], tree: { nodes: tree("Each claim checked.") } }),
    assetHistory: async (id: string) => id === "organization"
      ? { id, active: "org-1", versions: [{ version: "org-1", asset: { content: { nodes: tree("Each claim checked.") } } }, { version: "org-2", asset: { content: { nodes: tree("Each claim checked, and how many could not be.") } } }] }
      : { id, active: "pb-1", versions: [{ version: "pb-1", asset: { content: { instructions: "Read reports in full." } } }, { version: "pb-2", asset: { content: { instructions: "Read reports in full, tables included." } } }] },
    proposals: async () => [],
    trial: async () => "art-trial-step",
  } as unknown as EngineClient;
  const judgments = new Judgments({ harness: studio.harness, engine, replays: () => ({}) as ReplayDependencies, place: withPlaybook, judge: () => "faux/faux-1@judges-v" });
  try {
    const role = `You read broker reports.\n\n${playbookText("Read reports in full.")}`;
    const handoff = { brief: "The report.", returns: "Each claim checked." };
    const start = { request: { title: "Read the report", objective: "Read it." }, instructions: role, agent: { id: "agent-reader", version: "a1", name: "Report Reader" }, above: { node: "research-assistant", reports: [{ id: "agent-reader", name: "Report Reader", role: null, handoff }] }, view: { node: "agent-reader" } } as unknown as WorkStartInputs;
    const execution = { model: { provider: "faux", modelId: "faux-1" }, thinking: "off", instructions: unitInstructions(role, 'u1 "Read the report"', handoff), extensions: [], binding: { kind: "workspace", node: "agent-reader", mounts: [] } } as unknown as ExecutionSnapshot;
    const assembly = { unit: "u1", start, execution };
    const same = await judgments.armedStep(assembly, { manifest: { "playbook-agent-reader": { kind: "playbook", version: "pb-1" }, organization: { kind: "organization", version: "org-1" } } }, true);
    assert.equal(same.start, start, "nothing changed: the captured start");
    assert.equal(same.execution.instructions, execution.instructions);
    const changed = await judgments.armedStep(assembly, { manifest: { "playbook-agent-reader": { kind: "playbook", version: "pb-2" }, organization: { kind: "organization", version: "org-2" } } }, true);
    assert.ok(changed.start.instructions!.includes("Read reports in full, tables included."), "the arm's Playbook in the agent's own instructions");
    assert.equal(changed.start.above.reports[0]!.handoff?.returns, "Each claim checked, and how many could not be.", "the arm's hand-back in the caller's view");
    assert.equal(changed.execution.instructions, unitInstructions(changed.start.instructions, 'u1 "Read the report"', changed.start.above.reports[0]!.handoff), "rebuilt as Work rebuilds it, so its replay check reads the same");
  } finally { await studio.close(); }
});

test("a request the coordinator planned itself is a plan case too, and runs whole from its own planning turn (§305)", async () => {
  const sample = (root: string, at: number, extra: Partial<Sample>): Sample => ({ root, conversation: "c", at, nodes: ["research-assistant", "helper-reviewer"], capture: `art-${root}`, replayable: [], agent: "research-assistant", work_kind: "other", source: "went_well", ...extra });
  const cases = planCases([sample("own", 2, { planned: "caller" }), sample("planner", 1, { nodes: ["research-assistant", PLANNER] }), sample("unplanned", 3, {})], new Set(), 5);
  assert.deepEqual(cases.map((item) => item.case), ["own", "planner"], "a coordinator's own plan and the Planner's, never unplanned work");
  // Its capture has the plan the coordinator set and no Planner run: the pair gets no Planner position.
  const execution = { model: { provider: "faux", modelId: "faux-1" }, thinking: "off", instructions: "Coordinate.", extensions: [], binding: { kind: "workspace", node: "research-assistant", mounts: [] } };
  const captured = { transcript: { node: "research-assistant", execution, _original: { input: "Compare the two setups." }, plans: [{ id: "p1", _original: { definition: { id: "p1", steps: [] } } }] } };
  const asked: { plan: string; input: string; planning: unknown }[] = [];
  const deps = { engine: { experience: async () => captured } as unknown as EngineClient, planner: async (_record: unknown, plan: string, _execution: unknown, input: string, planning: unknown) => (asked.push({ plan, input, planning }), { reason: "recorded" }) } as unknown as ReplayDependencies;
  const read = await planPair(deps, "art-own", [{}, {}]);
  assert.deepEqual([asked, read], [[{ plan: "p1", input: "Compare the two setups.", planning: undefined }], { reason: "recorded" }]);
  // When its units reported back, the turn had several inputs: the request is its first (found in §305's L2).
  captured.transcript._original = { first: { input: "Compare the two setups." } } as never;
  asked.length = 0;
  await planPair(deps, "art-own", [{}, {}]);
  assert.deepEqual(asked.map((item) => item.input), ["Compare the two setups."]);
  // A plan the host made around a single delegation is not the coordinator's planning (§308): beside a plan it set, the
  // set one is matched; alone, nothing is.
  const stray = { id: "p2", _original: { definition: { id: "p2", steps: [], made: { by: "delegation", unit: "u3" } } } };
  captured.transcript.plans = [...captured.transcript.plans, stray] as never;
  asked.length = 0;
  await planPair(deps, "art-own", [{}, {}]);
  assert.deepEqual(asked.map((item) => item.plan), ["p1"]);
  captured.transcript.plans = [stray] as never;
  asked.length = 0;
  assert.ok("reason" in (await planPair(deps, "art-own", [{}, {}])));
  assert.equal(asked.length, 0);
});

test("P1-RAQS-02: Day 27 cumulative evaluation & lookback use actual activation timestamps across A->B->A reactivation, manual rollback, and legacy_unknown", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("Noted.")), "judgments-day27-activation");
  const dayMs = 86_400_000;
  const nowMs = Date.now();
  // Anchor Day 27 = nowMs so Day 0 = nowMs - 27d, Day 4 = nowMs - 23d, Day 10 = nowMs - 17d, Day 26 = nowMs - 1d.
  const daySec = (d: number) => (nowMs - (27 - d) * dayMs) / 1000;
  const refAt = nowMs - (27 - 10) * dayMs; // Reference established on Day 10 (17 days ago < 30-day fallback!)

  // Exact A(Day 0/1) -> B(Day 2/3) -> A(Day 4/26) reactivation + 1 new adoption (Day 26) + 1 manual rollback (Day 26) + 1 legacy_unknown row.
  const p3Reactivated = {
    id: "prop-reactivate-A",
    source: "study-3",
    asset_id: "method-clock",
    candidate_version: "ver-A",
    created: daySec(4), // Drafted Day 4 (< reference Day 10!)
    decided_at: daySec(26),
    adopted_at: daySec(26),
    activated_at: daySec(26),
    timing_basis: "recorded" as const,
  } as unknown as ProposalItem;
  const p4SameContent = {
    id: "prop-same-content",
    source: "study-4",
    asset_id: "skill-check",
    candidate_version: "ver-same",
    created: daySec(5),
    decided_at: daySec(26),
    adopted_at: daySec(26),
    activated_at: null,
    timing_basis: "recorded" as const,
  } as unknown as ProposalItem;
  const pLegacyUnknown = {
    id: "prop-legacy",
    source: "study-old",
    asset_id: "skill-legacy",
    candidate_version: "ver-old",
    created: daySec(25), // Even though created > Day 10, legacy_unknown MUST NOT be misattributed!
    decided_at: null,
    adopted_at: null,
    activated_at: null,
    timing_basis: "legacy_unknown" as const,
  } as unknown as ProposalItem;

  // Verify single authoritative adoptionTimestampMs helper & adoptedAt on A->B->A reactivation
  assert.equal(adoptionTimestampMs(p3Reactivated), daySec(26) * 1000);
  assert.equal(adoptionTimestampMs(p4SameContent), daySec(26) * 1000);
  assert.equal(adoptionTimestampMs(pLegacyUnknown), null);

  let returnRollback = false;
  const engine = {
    organization: async () => ({ version: "org-1", root: "research-assistant", nodes: [{ id: "research-assistant", name: "Research Assistant" }], skills: [], tree: { nodes: {} } }),
    assets: async (kind: string) =>
      kind === "skill"
        ? [{ id: "method-clock", version: "ver-A", parent: "ver-B", created: daySec(1), asset: { kind: "skill", name: "method-clock", scope: "", content: {} } }]
        : [],
    proposals: async (state: string) => (state === "adopted" ? [p3Reactivated, p4SameContent, pLegacyUnknown] : []),
    assetActivations: async () => [
      // Duplicate of p3Reactivated (same asset_id, version, at) -> MUST deduplicate to 1, NEVER double-count!
      { asset_id: "method-clock", proposal_id: "prop-reactivate-A", version: "ver-A", at: daySec(26), reviewed: true, kind: "adopt" },
      ...(returnRollback
        ? [{ asset_id: "skill-manual", proposal_id: null, version: "ver-prev", at: daySec(26), reviewed: false, kind: "rollback" }]
        : []),
    ],
    assetLineage: async () => ({
      id: "method-clock",
      name: "Evidence check",
      kind: "skill",
      active: "ver-A",
      versions: [{ version: "ver-A", parent: null, created: daySec(1), active: true, origin: { kind: "learning", ref: "study-1" }, asset: {} }],
      candidates: [],
      sources: [],
      activations: [
        { asset_id: "method-clock", proposal_id: "prop-1", version: "ver-A", at: daySec(1), reviewed: true, kind: "adopt" },
        { asset_id: "method-clock", proposal_id: "prop-2", version: "ver-B", at: daySec(3), reviewed: true, kind: "adopt" },
        { asset_id: "method-clock", proposal_id: "prop-reactivate-A", version: "ver-A", at: daySec(26), reviewed: true, kind: "adopt" },
      ],
      events: [],
    }),
  } as unknown as EngineClient;

  // adoptedAt must return Day 26 (NOT version birth Day 1 and NOT draft Day 4!)
  assert.equal(await adoptedAt(engine, p3Reactivated), daySec(26) * 1000);
  assert.equal(await adoptedAt(engine, pLegacyUnknown), undefined);

  const judgments = new Judgments({
    harness: studio.harness,
    engine,
    replays: () => ({}) as ReplayDependencies,
    place: withPlaybook,
    judge: () => "faux/faux-1@judges-v",
  });
  try {
    await studio.harness.commit(async (tx) => {
      const curator = await tx.doc(CuratorDoc);
      curator.samples = { r1: sample("r1", nowMs - dayMs) };
      curator.reference = { manifest: { "method-clock": { kind: "skill", version: "ver-B" } }, at: refAt, by: "platform", reason: "Day 10 ref" };
      curator.noise = { "faux/faux-1@judges-v": { worse: 0.02, same: 0.96, better: 0.02, readings: 24, differ: 0, judge: "faux/faux-1@judges-v", seen: { worse: 0, better: 0 } } };
    }, BG);

    // Without manual rollback: only 2 valid changes since Day 10 (p3Reactivated deduplicated with activation + p4SameContent; pLegacyUnknown excluded) -> < 3, so cumulative check MUST NOT fire!
    assert.equal(await judgments.checkOnce(), false, "2 changes (deduplicated reactivation + same-content; legacy_unknown excluded) must stay below threshold 3");

    // Adding Day 26 manual rollback (no proposal row!) brings deduplicated count to 3 -> cumulative check FIRES at Day 27!
    returnRollback = true;
    assert.equal(await judgments.checkOnce(), true, "Day 26 reactivation + same-content + manual rollback reaches threshold 3 on Day 27");
    const started = Object.values((await studio.harness.snapshot(CuratorDoc, BG))?.judgments ?? {}).find((j) => j.kind === "cumulative");
    assert.ok(started, "cumulative judgment opened on Day 27");
  } finally {
    await studio.close();
  }
});

test("RSI-HIST-01: 4-bucket selector eliminates family blindness, preserves invariants, handles drift revalidation, and harvests probes", async () => {
  const { harvestProbeTemplates, markDriftRevalidation, retireBeyond } = await import("../src/learning/curator.ts");
  const { selectProtectionCases } = await import("../src/learning/judgment.ts");

  const env1 = { modelId: "m1", judgeId: "j1", rulerVersion: "r1", engineVersion: "e1", regimeTag: "normal" };
  const env2 = { ...env1, modelId: "m2", regimeTag: "volatile" };

  // 1. Invariant eviction immunity in retireBeyond across 60 samples in one family
  const map: Record<string, Sample> = {};
  const kinds: Sample["work_kind"][] = ["data_check", "backtest_reading", "report_reading", "delivery"];
  let t = 1_700_000_000_000;
  map["inv-pit"] = { ...sample("inv-pit", t, "research-assistant", "data_check"), tier: "invariant", lastVerifiedEnv: env1 };
  map["inv-priv"] = { ...sample("inv-priv", t + 1, "research-assistant", "data_check"), tier: "invariant", lastVerifiedEnv: env1 };
  for (let k = 0; k < kinds.length; k++) {
    for (let i = 0; i < 60; i++) {
      t += 1000;
      const root = `k${k}-${i}`;
      map[root] = { ...sample(root, t, "research-assistant", kinds[k]!), lastVerifiedEnv: env1 };
      retireBeyond(map, `research-assistant:${kinds[k]!}`, t, false);
    }
  }
  assert.equal(map["inv-pit"]!.retired, undefined, "invariant sample MUST survive retireBeyond capacity eviction");
  assert.equal(map["inv-priv"]!.retired, undefined, "invariant sample MUST survive retireBeyond capacity eviction");

  // 2. Drift auto-marks needsRevalidation & never auto-passes new env
  const activeBefore = Object.values(map).filter((s) => !s.retired);
  const marked = markDriftRevalidation(map, env2, t + 10_000);
  assert.equal(marked, activeBefore.length);
  assert.deepEqual(map["inv-pit"]!.needsRevalidation?.reasons, ["model_changed", "regime_changed"]);

  // 3. Deterministic 4-bucket selection covers ALL 4 batched families + preserves invariants + records inclusionProb
  const sel1 = selectProtectionCases(activeBefore, 40, { seed: "det-seed", now: t + 20_000 });
  const sel2 = selectProtectionCases(activeBefore, 40, { seed: "det-seed", now: t + 20_000 });
  assert.deepEqual(sel1.selected.map((x) => x.sample.root), sel2.selected.map((x) => x.sample.root), "strictly deterministic");
  assert.equal(sel1.selected.length, 40);
  assert.equal(sel1.report.uncovered_scope.length, 0, "all 4 families covered (no 0/0/0/40 blindness)");
  assert.equal(sel1.report.bucketCounts.invariant.selected, 2);
  assert.ok(sel1.report.bucketCounts.random_holdout.selected >= 1);
  assert.ok(sel1.selected.filter((x) => x.bucket === "random_holdout").every((x) => typeof x.inclusionProb === "number" && x.inclusionProb > 0 && x.inclusionProb <= 1));
  assert.equal(sel1.report.needs_revalidation.total, activeBefore.length);
  assert.equal(sel1.report.coverageDeficit, false);

  // 4. Coverage deficit flagged when invariants exceed budget
  const manyInv = Array.from({ length: 10 }, (_, i) => ({ ...sample(`inv-${i}`, i), tier: "invariant" as const }));
  const deficit = selectProtectionCases(manyInv, 5, { seed: "def", now: t });
  assert.equal(deficit.report.coverageDeficit, true);

  // 5. Probe harvesting from supported learning_study finding (negative guardrail only, ignores refuted)
  const fakeDoc = { judged: {}, day: "", started: 0, desk: null } as unknown as Parameters<typeof harvestProbeTemplates>[0];
  const harvested = harvestProbeTemplates(
    fakeDoc,
    "study-b2",
    {
      findings: [
        {
          status: "supported",
          probe_template: {
            trigger_condition: "Current-only industry field used in historical neutralize",
            parameter_slots: ["dataset_kind"],
            positive_case: "PIT synthetic dataset succeeds",
            negative_case: "Current-only dataset refuses with pit_field_ineligible",
            verifier_kind: "deterministic",
            expected_invariant: "pit_field_ineligible raised",
          },
        },
        {
          status: "refuted",
          probe_template: {
            trigger_condition: "Should be ignored",
            parameter_slots: [],
            positive_case: "Ignored",
            negative_case: "Ignored",
            verifier_kind: "judge",
            expected_invariant: "Ignored",
          },
        },
      ],
    },
    t + 30_000,
  );
  assert.equal(harvested.length, 1);
  assert.equal(harvested[0]!.guardrail, "negative_only");
  assert.equal(Object.keys(fakeDoc.probes ?? {}).length, 1);

  // 6. End-to-end Judgment: Bucket 1 invariant consistent break forces rejected even when family < minCases
  const studio = await openStudio(fixture, scriptedModels(() => say("Noted.")), "judgments-rsi-hist-01");
  const capture = { transcript: { node: "research-assistant", input_count: 1, input: "Check PIT", process: "Checked.", answer: "OK", execution: { model: { provider: "faux", modelId: "faux-1" }, thinking: "off", instructions: playbookText("Check PIT"), extensions: ["skills"], binding: { kind: "workspace", node: "research-assistant", mounts: [], toolsOff: [] } } } };
  const engine = {
    organization: async () => ({ version: "org-1", root: "research-assistant", nodes: [{ id: "research-assistant", name: "Research Assistant" }], skills: [], tree: { nodes: {} } }),
    assets: async () => [],
    proposals: async () => [],
    assetActivations: async () => [],
    trial: async () => "art-trial-inv",
    experience: async () => capture,
  } as unknown as EngineClient;
  let callIdx = 0;
  const models = { getModel: () => ({}), completeSimple: async () => ({ content: [{ type: "toolCall", name: "record_comparison", arguments: { worse: "neither", reasons: "Same." } }] }) } as unknown as Models;
  const replays = (): ReplayDependencies => ({
    engine,
    models,
    judge: () => ({ provider: "faux", modelId: "faux-1", thinking: "off" }),
    // Parent arm (even calls) passes hard check (unresolved: null); candidate arm (odd calls) fails hard check consistently!
    sandbox: async () => {
      const isCandidate = callIdx++ % 2 === 1;
      return { process: "Checked.", answer: "OK", reads: [], limited: false, unresolved: isCandidate ? "work:bad@1" : null, reminders: 0 };
    },
  });
  const judgments = new Judgments({
    harness: studio.harness,
    engine,
    replays,
    place: withPlaybook,
    judge: () => "faux/faux-1@judges-v",
    environment: () => env2,
  });
  try {
    await studio.harness.commit(async (tx) => {
      const curator = await tx.doc(CuratorDoc);
      curator.samples = {
        "inv-1": { ...sample("inv-1", 100), tier: "invariant", lastVerifiedEnv: env1 },
        "std-1": { ...sample("std-1", 200), tier: "standard", lastVerifiedEnv: env1 },
      };
    }, BG);
    await judgments.checkOnce(); // sets reference
    await judgments.checkOnce(); // runs drift marking + starts A/A judgment
    for (let r = 0; r < 10; r++) await judgments.checkOnce();
    const after = (await studio.harness.snapshot(CuratorDoc, BG))!;
    const settled = Object.values(after.judgments ?? {})[0]!;
    assert.equal(settled.verdict?.verdict, "rejected", "consistent hard break on invariant MUST reject immediately");
    assert.ok(settled.verdict?.reasons.some((r) => r.includes("Invariant guardrail regression")));
    assert.ok(settled.coverageReport, "coverageReport persisted on settled judgment");
    assert.ok(settled.coverageReport?.targeted_vs_random_pass_rate, "targeted vs random_holdout pass rates separated");
    assert.ok(after.samples!["inv-1"]!.lastCheckedAt, "lastCheckedAt updated on settle");
    assert.ok(after.samples!["inv-1"]!.needsRevalidation, "failed invariant keeps needsRevalidation under drifted env");
  } finally {
    await studio.close();
  }
});

test("CX-RSI-HIST-01A & CX-RSI-HIST-01B: single-source coverage report matches persisted cases across all modes, and production Studio wires live environment drift", async () => {
  const { startGateway } = await import("../src/http/server.ts");
  const {
    mergeSelectionsWithCoverage,
    selectOrdinaryCases,
    selectPackageCases,
    selectPlanCases,
    selectStratifiedCases,
  } = await import("../src/learning/judgment.ts");
  const { markDriftRevalidation } = await import("../src/learning/curator.ts");
  const now = 1_765_000_000_000;

  // 1. Ordinary 40-case budget: 20 improvement + 25 invariant + 15 ordinary -> persisted 20 improve + 20 invariant + 0 lru + 0 random!
  const defectSample = (root: string, at: number, node = "research-assistant"): Sample => ({
    ...sample(root, at, node, "data_check"),
    source: "open_defect",
    defect: { what: "Defect", node, component: "hard" },
  });
  const mixSamples: Sample[] = [
    ...Array.from({ length: 20 }, (_, i) => defectSample(`imp-${i}`, now - 1000 - i)),
    ...Array.from({ length: 25 }, (_, i) => ({ ...sample(`inv-${i}`, now - 5000 - i, "research-assistant", "data_check"), tier: "invariant" as const })),
    ...Array.from({ length: 15 }, (_, i) => sample(`std-${i}`, now - 9000 - i, "research-assistant", "backtest_reading")),
  ];
  const ordSel = selectOrdinaryCases(mixSamples, 160, undefined, { seed: "ord-check", now, includeBucketMeta: true });
  assert.equal(ordSel.cases.length, 40);
  assert.equal(ordSel.cases.filter((c) => Boolean(c.defect)).length, 20);
  assert.equal(ordSel.cases.filter((c) => c.bucket === "invariant").length, 20);
  assert.equal(ordSel.cases.filter((c) => c.bucket === "lru_rotation").length, 0);
  assert.equal(ordSel.cases.filter((c) => c.bucket === "random_holdout").length, 0);
  assert.equal(ordSel.report.bucketCounts.invariant.selected, 20);
  assert.equal(ordSel.report.bucketCounts.invariant.eligible, 25);
  assert.equal(ordSel.report.bucketCounts.lru_rotation.selected, 0);
  assert.equal(ordSel.report.bucketCounts.random_holdout.selected, 0);
  assert.equal(ordSel.report.uncoveredInvariants.length, 5);
  assert.equal(ordSel.report.coverageDeficit, true);

  // 2. Package isolation: member A has 40 ordinary samples while unrelated member B has 42 invariants -> NO cross-member deficit!
  const pkgSamples: Sample[] = [
    ...Array.from({ length: 40 }, (_, i) => sample(`a-${i}`, now - i, "data-steward", "data_check")),
    ...Array.from({ length: 42 }, (_, i) => ({ ...sample(`b-inv-${i}`, now - 1000 - i, "report-reader", "report_reading"), tier: "invariant" as const })),
  ];
  const pkgSel = selectPackageCases(pkgSamples, "data-steward", "study-a", new Set(), 160, undefined, [], { seed: "pkg-iso", now, includeBucketMeta: true });
  assert.equal(pkgSel.cases.length, 40);
  assert.equal(pkgSel.report.coverageDeficit, false);
  assert.equal(pkgSel.report.uncoveredInvariants.length, 0);
  assert.equal(pkgSel.report.bucketCounts.invariant.eligible, 0);
  assert.equal(pkgSel.report.bucketCounts.invariant.selected, 0);
  assert.equal(
    pkgSel.report.bucketCounts.lru_rotation.selected + pkgSel.report.bucketCounts.random_holdout.selected,
    40,
  );
  assert.equal(
    pkgSel.report.bucketCounts.random_holdout.selected,
    pkgSel.cases.filter((c) => c.bucket === "random_holdout").length,
  );
  assert.ok(pkgSel.report.bucketCounts.random_holdout.selected >= 1);

  // 3. Stratified dual-member (2x40 ordinary) + 1 empty heavy-weight stratum:
  //    - Empty stratum (even with weight 500) NEVER dilutes active 30:10 ratio (stays 30/10, randA === 6, randB === 2)
  //    - random_holdout survives post-allocation with exact final inclusionProb
  const stratSamples: Sample[] = [
    ...Array.from({ length: 40 }, (_, i) => sample(`sA-${i}`, now - i, "data-steward", "data_check")),
    ...Array.from({ length: 40 }, (_, i) => sample(`sB-${i}`, now - i, "report-reader", "report_reading")),
  ];
  const stratSel = selectStratifiedCases(
    stratSamples,
    [
      { node: "data-steward", weight: 30 },
      { node: "report-reader", weight: 10 },
      { node: "untested-agent", weight: 500 },
    ],
    new Set(),
    160,
    undefined,
    { seed: "strat-check", now, includeBucketMeta: true },
  );
  assert.equal(stratSel.cases.length, 40);
  assert.equal(stratSel.cases.filter((c) => c.node === "data-steward").length, 30);
  assert.equal(stratSel.cases.filter((c) => c.node === "report-reader").length, 10);
  const stratRand = stratSel.cases.filter((c) => c.bucket === "random_holdout");
  assert.ok(stratRand.length >= 2, "random_holdout must survive stratified allocation");
  assert.equal(stratSel.report.bucketCounts.random_holdout.selected, stratRand.length);
  assert.deepEqual(stratSel.report.untestedStrata, ["untested-agent"]);
  // Verify exact final stratum inclusionProb for data-steward (budget 30: 24 LRU + 6 random from remaining 16 => 6/16)
  const randA = stratRand.filter((c) => c.node === "data-steward");
  const randB = stratRand.filter((c) => c.node === "report-reader");
  assert.equal(randA.length, 6);
  assert.equal(randB.length, 2);
  assert.ok(randA.every((c) => Math.abs((c.inclusionProb ?? 0) - 6 / 16) < 1e-12));
  assert.ok(randB.every((c) => Math.abs((c.inclusionProb ?? 0) - 2 / 32) < 1e-12));

  // 3b. Package unused reader reservation NEVER double-counts protectionBudget (0-case and 1-case reader stay at 40)
  const pkgZeroReader = selectPackageCases(
    Array.from({ length: 40 }, (_, i) => sample(`m-${i}`, now - i, "data-steward", "data_check")),
    "data-steward",
    "study-r0",
    new Set(),
    160,
    undefined,
    ["empty-reader"],
    { seed: "pkg-r0", now, includeBucketMeta: true },
  );
  assert.equal(pkgZeroReader.cases.length, 40);
  assert.equal(pkgZeroReader.report.budgetAllocation.protectionBudget, 40, "0-case reader MUST NOT inflate protectionBudget to 42");
  assert.equal(pkgZeroReader.report.budgetAllocation.unusedReaderReservation, 2);

  const pkgOneReader = selectPackageCases(
    [
      ...Array.from({ length: 40 }, (_, i) => sample(`m1-${i}`, now - i, "data-steward", "data_check")),
      sample("r1-only", now - 500, "one-reader", "report_reading"),
    ],
    "data-steward",
    "study-r1",
    new Set(),
    160,
    undefined,
    ["one-reader"],
    { seed: "pkg-r1", now, includeBucketMeta: true },
  );
  assert.equal(pkgOneReader.cases.length, 40);
  assert.equal(pkgOneReader.report.budgetAllocation.protectionBudget, 40, "1-case reader MUST NOT inflate protectionBudget to 41");
  assert.equal(pkgOneReader.report.budgetAllocation.readerProtectionSelected, 1);
  assert.equal(pkgOneReader.report.budgetAllocation.unusedReaderReservation, 1);

  // 3c. Shared-case mixed-strata converges to full 40 distinct cases without premature stop at 30
  const sharedTwoMember: Sample[] = [
    ...Array.from({ length: 30 }, (_, i) => sample(`uniqA-${i}`, now - i, "data-steward", "data_check")),
    ...Array.from({ length: 10 }, (_, i) => ({
      ...sample(`sharedAB-${i}`, now - 100 - i, "data-steward", "data_check"),
      nodes: ["data-steward", "report-reader"],
      replayable: ["data-steward", "report-reader"],
    })),
  ];
  const sharedSel2 = selectStratifiedCases(
    sharedTwoMember,
    [
      { node: "data-steward", weight: 30 },
      { node: "report-reader", weight: 10 },
    ],
    new Set(),
    160,
    undefined,
    { seed: "shared-2", now, includeBucketMeta: true },
  );
  assert.equal(sharedSel2.cases.length, 40, "2-member shared pool of 40 distinct samples MUST reach 40 (not stop at 30)");
  assert.equal(new Set(sharedSel2.cases.map((c) => c.case)).size, 40);

  const sharedThreeMember: Sample[] = [
    ...Array.from({ length: 10 }, (_, i) => sample(`uA3-${i}`, now - i, "node-a", "data_check")),
    ...Array.from({ length: 10 }, (_, i) => ({
      ...sample(`shAB3-${i}`, now - 50 - i, "node-a", "data_check"),
      nodes: ["node-a", "node-b"],
      replayable: ["node-a", "node-b"],
    })),
    ...Array.from({ length: 30 }, (_, i) => sample(`uC3-${i}`, now - 200 - i, "node-c", "report_reading")),
  ];
  const sharedSel3 = selectStratifiedCases(
    sharedThreeMember,
    [
      { node: "node-a", weight: 30 },
      { node: "node-b", weight: 10 },
      { node: "node-c", weight: 5 },
    ],
    new Set(),
    160,
    undefined,
    { seed: "shared-3", now, includeBucketMeta: true },
  );
  assert.equal(sharedSel3.cases.length, 40, "3-member overlapping pool MUST converge remaining quota to node-c and reach 40");
  assert.equal(new Set(sharedSel3.cases.map((c) => c.case)).size, 40);
  const randC3 = sharedSel3.cases.filter((c) => c.node === "node-c" && c.bucket === "random_holdout");
  assert.ok(randC3.length >= 1 && randC3.every((c) => typeof c.inclusionProb === "number" && c.inclusionProb > 0 && c.inclusionProb <= 1));

  // 4. Mixed plan + ordinary merge preserves exact counts without re-selection
  const planSamples: Sample[] = [
    ...mixSamples,
    { ...sample("pl-1", now - 50, "research-assistant", "planning"), planned: "planner" },
    { ...sample("pl-2", now - 60, "research-assistant", "planning"), planned: "planner" },
  ];
  const planSel = selectPlanCases(planSamples, new Set(), 2, undefined, { seed: "mix-plan", now, includeBucketMeta: true });
  const restSel = selectOrdinaryCases(planSamples, 120, undefined, { seed: "mix-rest", now, includeBucketMeta: true, exclude: new Set(planSel.cases.map((c) => c.case)) });
  const merged = mergeSelectionsWithCoverage(planSel, restSel, now);
  assert.equal(merged.report.scope.mode, "mixed");
  assert.equal(merged.report.budgetAllocation.planSelected, 2);
  assert.equal(
    merged.report.bucketCounts.invariant.selected,
    merged.cases.filter((c) => !c.search && !c.defect && c.bucket === "invariant").length,
  );

  // 5. Real production Studio (studio.judgments) + GET /api/learning/protection + settlement verdict on coverageDeficit + live environment drift
  const studio = await openStudio(fixture, scriptedModels(() => say("Noted.")), "judgments-prod-env-and-api", { switches: { cumulative_protection: "on" } });
  const gateway = await startGateway(studio, { port: 0 });
  try {
    const prodEnv = await studio.currentEnvironment();
    assert.ok(prodEnv.modelId && prodEnv.judgeId && prodEnv.rulerVersion && prodEnv.engineVersion && prodEnv.regimeTag);
    assert.notEqual(prodEnv.engineVersion, "unavailable");

    const oldEnv = {
      modelId: "legacy/old-model",
      judgeId: "legacy/old-judge@v0",
      rulerVersion: "legacy-ruler@v0",
      engineVersion: "legacy-engine-sha",
      regimeTag: "retrieval=legacy",
    };
    await studio.harness.commit(async (tx) => {
      const curator = await tx.doc(CuratorDoc);
      curator.samples = Object.fromEntries(
        mixSamples.map((s) => [s.root, { ...s, lastVerifiedEnv: oldEnv }]),
      );
      curator.judged = Object.fromEntries(
        mixSamples.filter((s) => s.defect).map((s) => [s.root, { at: now, conversation: s.conversation, learn: true, reasons: "feedback", trigger: "feedback" as const }]),
      );
    }, BG);

    assert.equal(await studio.judgments.checkOnce(), true, "sets reference");
    assert.equal(await studio.judgments.checkOnce(), true, "marks drift via production currentEnvironment and opens A/A judgment");
    const docAfterOpen = (await studio.harness.snapshot(CuratorDoc, BG))!;
    assert.deepEqual(docAfterOpen.lastEnv, prodEnv, "production Studio persists lastEnv");
    const openedJudgment = Object.values(docAfterOpen.judgments ?? {})[0]!;
    assert.deepEqual(openedJudgment.environment, prodEnv, "opened judgment persists live production environment");
    assert.equal(openedJudgment.cases.filter((c) => c.bucket === "invariant").length, 20);
    assert.equal(openedJudgment.cases.filter((c) => c.bucket === "random_holdout").length, 0);

    const protResp = await (await fetch(`http://127.0.0.1:${gateway.port}/api/learning/protection`)).json() as {
      lastEnv: typeof prodEnv | null;
      latest: { cases: number; environment: typeof prodEnv | null; coverageReport: typeof ordSel.report | null } | null;
    };
    assert.deepEqual(protResp.lastEnv, prodEnv);
    assert.deepEqual(protResp.latest?.environment, prodEnv);
    assert.equal(protResp.latest?.cases, 40);
    assert.equal(protResp.latest?.coverageReport?.coverageDeficit, true);
    assert.equal(protResp.latest?.coverageReport?.uncoveredInvariants.length, 5);
    assert.equal(protResp.latest?.coverageReport?.bucketCounts.invariant.selected, 20);
    assert.equal(protResp.latest?.coverageReport?.bucketCounts.lru_rotation.selected, 0);
    assert.equal(protResp.latest?.coverageReport?.bucketCounts.random_holdout.selected, 0);
    assert.equal(protResp.latest?.coverageReport?.needs_revalidation.total, 40, "all 40 scoped protection samples flagged for drift under real Studio environment");
    assert.equal(protResp.latest?.coverageReport?.environmentComplete, true);

    // Independent settlement check: coverageDeficit=true MUST prevent passing as proven/not_proven (settles inconclusive)
    const defStudio = await openStudio(fixture, scriptedModels(() => say("Noted.")), "judgments-deficit-settle");
    try {
      const cap = { transcript: { node: "research-assistant", input_count: 1, input: "Check", process: "OK.", answer: "OK", execution: { model: { provider: "faux", modelId: "faux-1" }, thinking: "off", instructions: playbookText("Check"), extensions: ["skills"], binding: { kind: "workspace", node: "research-assistant", mounts: [], toolsOff: [] } } } };
      const fakeEng = {
        organization: async () => ({ version: "org-1", root: "research-assistant", nodes: [{ id: "research-assistant", name: "Research Assistant" }], skills: [], tree: { nodes: {} } }),
        assets: async () => [],
        proposals: async () => [],
        assetActivations: async () => [],
        trial: async () => "art-trial-def",
        experience: async () => cap,
      } as unknown as EngineClient;
      const fakeModels = { getModel: () => ({}), completeSimple: async () => ({ content: [{ type: "toolCall", name: "record_comparison", arguments: { worse: "neither", reasons: "Same." } }] }) } as unknown as Models;
      const defJudgments = new Judgments({
        harness: defStudio.harness,
        engine: fakeEng,
        replays: () => ({
          engine: fakeEng,
          models: fakeModels,
          judge: () => ({ provider: "faux", modelId: "faux-1", thinking: "off" }),
          sandbox: async () => ({ process: "OK.", answer: "OK", reads: [], limited: false, unresolved: null, reminders: 0 }),
        }),
        place: withPlaybook,
        judge: () => "faux/faux-1@judges-v",
        environment: () => prodEnv,
      });
      await defStudio.harness.commit(async (tx) => {
        const curator = await tx.doc(CuratorDoc);
        // 45 invariants > 40 budget -> 5 uncovered -> coverageDeficit = true
        curator.samples = Object.fromEntries(
          Array.from({ length: 45 }, (_, i) => [
            `def-inv-${i}`,
            { ...sample(`def-inv-${i}`, now - i, "research-assistant", "data_check"), tier: "invariant" as const, lastVerifiedEnv: prodEnv },
          ]),
        );
      }, BG);
      await defJudgments.checkOnce(); // reference
      await defJudgments.checkOnce(); // open judgment with 40/45 invariants -> coverageDeficit=true
      // Run to settlement (all pairs identical -> would be not_proven without coverageDeficit!)
      for (let step = 0; step < 90; step++) {
        const snap = await defStudio.harness.snapshot(CuratorDoc, BG);
        const j = Object.values(snap?.judgments ?? {})[0];
        if (j?.settled !== undefined) break;
        await defJudgments.checkOnce();
      }
      const settledDef = Object.values((await defStudio.harness.snapshot(CuratorDoc, BG))?.judgments ?? {})[0]!;
      assert.ok(settledDef.settled !== undefined);
      assert.equal(settledDef.coverageReport?.coverageDeficit, true);
      assert.equal(settledDef.verdict?.verdict, "inconclusive", "uncovered invariants MUST settle inconclusive rather than passing");
    } finally {
      await defStudio.close();
    }

    // Config switch check: switching runtime config changes studio.currentEnvironment() and immediately marks verified samples for revalidation!
    await studio.harness.commit(async (tx) => {
      const curator = await tx.doc(CuratorDoc);
      curator.judgments = {};
      curator.samples = {
        "verified-live": { ...sample("verified-live", now - 20), lastCheckedAt: now - 10, checkCount: 1, lastVerifiedEnv: prodEnv },
      };
    }, BG);
    const beforeSwitch = await studio.currentEnvironment();
    studio.runtime.set({ plan_review: "shadow" }, { actor: "test", reason: "test env switch", expected: studio.runtime.state().revision });
    const afterSwitch = await studio.currentEnvironment();
    assert.notEqual(afterSwitch.regimeTag, beforeSwitch.regimeTag, "switching runtime rule changes authoritative environment fingerprint");
    assert.equal(await studio.judgments.checkOnce(), true, "opens judgment after config switch");
    const afterSwitchDoc = (await studio.harness.snapshot(CuratorDoc, BG))!;
    assert.deepEqual(afterSwitchDoc.lastEnv, afterSwitch, "persisted lastEnv updates to switched environment");
    assert.ok(afterSwitchDoc.samples!["verified-live"]!.needsRevalidation?.reasons.includes("regime_changed"), "previously verified sample marked needsRevalidation on config switch");

    // Never infer "no drift" from missing environment provenance
    const missingMap: Record<string, Sample> = {
      "checked-no-env": { ...sample("checked-no-env", now - 10), lastCheckedAt: now - 5, checkCount: 1 },
    };
    assert.equal(markDriftRevalidation(missingMap, prodEnv, now), 1);
    assert.deepEqual(missingMap["checked-no-env"]!.needsRevalidation?.reasons, ["env_unverified"]);
    const noCurrentMap: Record<string, Sample> = {
      "has-env": { ...sample("has-env", now - 10), lastVerifiedEnv: prodEnv },
    };
    assert.equal(markDriftRevalidation(noCurrentMap, undefined, now), 1);
    assert.deepEqual(noCurrentMap["has-env"]!.needsRevalidation?.reasons, ["env_unverified"]);
  } finally {
    await gateway.close();
    await studio.close();
  }
});

test("MCA-RB2-02 / AQR-RB2-02: rejected or shadow package candidate pass NEVER clears parent drift needsRevalidation", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("Noted.")), "judgments-mca-rb2-02-package-drift");
  try {
    const now = Date.now();
    const env1 = { modelId: "m1", judgeId: "j1", rulerVersion: "r1", engineVersion: "e1", regimeTag: "base" };
    const env2 = { modelId: "m2", judgeId: "j1", rulerVersion: "r1", engineVersion: "e1", regimeTag: "base" };
    const fakeEng = {
      organization: async () => ({ version: "org-1", root: "research-assistant", nodes: [{ id: "research-assistant", name: "Research Assistant" }], skills: [], tree: { nodes: {} } }),
      assets: async () => [],
      proposals: async () => [],
      assetActivations: async () => [],
      reviewProposal: async () => ({}),
      withdrawJoint: async () => ({}),
      trial: async () => "art-trial-pkg",
    } as unknown as EngineClient;
    const judgments = new Judgments({
      harness: studio.harness,
      engine: fakeEng,
      replays: () => {
        throw new Error("no replay needed when all repeats are already recorded");
      },
      place: withPlaybook,
      judge: () => "faux/faux-1@judges-v",
      environment: () => env2,
    });

    await studio.harness.commit(async (tx) => {
      const curator = await tx.doc(CuratorDoc);
      curator.samples = {
        s_drift: {
          ...sample("s_drift", now - 2000, "research-assistant", "data_check"),
          lastVerifiedEnv: env1,
          needsRevalidation: { at: now - 1000, reasons: ["model_changed"] },
        },
        s_parent_ok: {
          ...sample("s_parent_ok", now - 1500, "research-assistant", "data_check"),
          lastVerifiedEnv: env1,
          needsRevalidation: { at: now - 1000, reasons: ["model_changed"] },
        },
        s_inv: {
          ...sample("s_inv", now - 1000, "research-assistant", "data_check"),
          tier: "invariant",
          lastVerifiedEnv: env1,
          needsRevalidation: { at: now - 1000, reasons: ["model_changed"] },
        },
      };
      curator.judgments = {
        "judgment-pkg-shadow": {
          id: "judgment-pkg-shadow",
          kind: "package",
          started: now - 500,
          judge: "faux/faux-1@judges-v",
          environment: env2,
          arms: { parent: {}, candidate: {}, proposals: ["prop-shadow-1"] },
          package: { study: "study-shadow", node: "research-assistant", joint: "joint-shadow", members: ["prop-shadow-1"], shadow: true },
          cases: [
            { case: "s_drift", capture: "art-s_drift", node: "research-assistant", family: "research-assistant:data_check", bucket: "high_risk" },
            { case: "s_parent_ok", capture: "art-s_parent_ok", node: "research-assistant", family: "research-assistant:data_check", bucket: "lru_rotation" },
            { case: "s_inv", capture: "art-s_inv", node: "research-assistant", family: "research-assistant:data_check", bucket: "invariant", tier: "invariant" },
          ],
          runs: {
            // s_drift: deployed parent fails hard=[0,0], unadopted shadow candidate passes hard=[1,1]
            "s_drift|parent|1": { hard: 0, checks: { references: null }, forbidden: {}, answer: "fail" },
            "s_drift|candidate|1": { hard: 1, checks: { references: null }, forbidden: {}, answer: "ok" },
            "s_drift|parent|2": { hard: 0, checks: { references: null }, forbidden: {}, answer: "fail" },
            "s_drift|candidate|2": { hard: 1, checks: { references: null }, forbidden: {}, answer: "ok" },
            // s_parent_ok: deployed parent passes hard=[1,1] with reading=0 (parent soft=0 >= 0)
            "s_parent_ok|parent|1": { hard: 1, checks: { references: null }, forbidden: {}, answer: "ok" },
            "s_parent_ok|candidate|1": { hard: 1, checks: { references: null }, forbidden: {}, answer: "ok" },
            "s_parent_ok|parent|2": { hard: 1, checks: { references: null }, forbidden: {}, answer: "ok" },
            "s_parent_ok|candidate|2": { hard: 1, checks: { references: null }, forbidden: {}, answer: "ok" },
            // s_inv: invariant breaks in candidate -> package settles rejected
            "s_inv|parent|1": { hard: 1, checks: { references: null }, forbidden: {}, answer: "ok" },
            "s_inv|candidate|1": { hard: 0, checks: { references: null }, forbidden: {}, answer: "fail" },
            "s_inv|parent|2": { hard: 1, checks: { references: null }, forbidden: {}, answer: "ok" },
            "s_inv|candidate|2": { hard: 0, checks: { references: null }, forbidden: {}, answer: "fail" },
          },
          readings: {
            "s_drift|1": 1,
            "s_drift|2": 1,
            "s_parent_ok|1": 0,
            "s_parent_ok|2": 0,
            "s_inv|1": -1,
            "s_inv|2": -1,
          },
          excluded: {},
          spent: 12,
        },
      };
    }, BG);

    assert.equal(await judgments.checkOnce(), true, "settles completed shadow package judgment");
    const afterDoc = (await studio.harness.snapshot(CuratorDoc, BG))!;
    const settled = afterDoc.judgments!["judgment-pkg-shadow"]!;
    assert.ok(settled.settled !== undefined);
    assert.equal(settled.verdict?.verdict, "rejected", "invariant break rejects shadow package");

    // Critical assertion (MCA-RB2-02 / AQR-RB2-02): s_drift failed in deployed parent arm -> MUST keep needsRevalidation & old env!
    assert.deepEqual(
      afterDoc.samples!["s_drift"]!.needsRevalidation?.reasons,
      ["model_changed"],
      "unadopted rejected/shadow candidate passing MUST NOT clear deployed parent drift needsRevalidation",
    );
    assert.deepEqual(
      afterDoc.samples!["s_drift"]!.lastVerifiedEnv,
      env1,
      "s_drift lastVerifiedEnv MUST remain env1 when deployed parent failed",
    );

    // Positive counterpart: s_parent_ok & s_inv passed in deployed parent arm (hard=1, soft>=0) -> verified under env2!
    assert.equal(afterDoc.samples!["s_parent_ok"]!.needsRevalidation, undefined);
    assert.deepEqual(afterDoc.samples!["s_parent_ok"]!.lastVerifiedEnv, env2);
    assert.equal(afterDoc.samples!["s_inv"]!.needsRevalidation, undefined);
    assert.deepEqual(afterDoc.samples!["s_inv"]!.lastVerifiedEnv, env2);
  } finally {
    await studio.close();
  }
});

test("CX-RA-B2-ENV: settlement uses only persisted judgment.environment verified against complete matching live env", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("Noted.")), "judgments-cx-ra-b2-env");
  try {
    const now = Date.now();
    const env1 = { modelId: "m1", judgeId: "j1", rulerVersion: "r1", engineVersion: "e1", regimeTag: "base" };
    const env2 = { modelId: "m2", judgeId: "j1", rulerVersion: "r1", engineVersion: "e1", regimeTag: "base" };
    const env3 = { modelId: "m3", judgeId: "j1", rulerVersion: "r1", engineVersion: "e1", regimeTag: "base" };
    const envUnavailable = { modelId: "m2", judgeId: "j1", rulerVersion: "r1", engineVersion: "unavailable", regimeTag: "base" };
    const fakeEng = {
      organization: async () => ({ version: "org-1", root: "research-assistant", nodes: [{ id: "research-assistant", name: "Research Assistant" }], skills: [], tree: { nodes: {} } }),
      assets: async () => [],
      proposals: async () => [],
      assetActivations: async () => [],
      reviewProposal: async () => ({}),
      withdrawJoint: async () => ({}),
      trial: async () => "art-trial-env",
    } as unknown as EngineClient;

    const runScenario = async (
      id: string,
      persistedEnv: typeof env2 | undefined,
      liveEnvOpt: "omit" | typeof env2 | undefined,
    ) => {
      const judgments = new Judgments({
        harness: studio.harness,
        engine: fakeEng,
        replays: () => {
          throw new Error("already complete");
        },
        place: withPlaybook,
        judge: () => "faux/faux-1@judges-v",
        ...(liveEnvOpt === "omit" ? {} : { environment: () => liveEnvOpt }),
      });
      await studio.harness.commit(async (tx) => {
        const curator = await tx.doc(CuratorDoc);
        curator.samples = {
          s1: {
            ...sample("s1", now - 2000, "research-assistant", "data_check"),
            lastVerifiedEnv: env1,
            needsRevalidation: { at: now - 1000, reasons: ["model_changed"] },
          },
        };
        curator.judgments = {
          [id]: {
            id,
            kind: "aa",
            started: now - 500,
            judge: "faux/faux-1@judges-v",
            ...(persistedEnv !== undefined ? { environment: persistedEnv } : {}),
            arms: { parent: {}, candidate: {} },
            cases: [{ case: "s1", capture: "art-s1", node: "research-assistant", family: "research-assistant:data_check", bucket: "lru_rotation" }],
            runs: {
              "s1|parent|1": { hard: 1, checks: { references: null }, forbidden: {}, answer: "ok" },
              "s1|candidate|1": { hard: 1, checks: { references: null }, forbidden: {}, answer: "ok" },
              "s1|parent|2": { hard: 1, checks: { references: null }, forbidden: {}, answer: "ok" },
              "s1|candidate|2": { hard: 1, checks: { references: null }, forbidden: {}, answer: "ok" },
            },
            readings: { "s1|1": 0, "s1|2": 0 },
            excluded: {},
            spent: 4,
          },
        };
      }, BG);
      assert.equal(await judgments.checkOnce(), true);
      const doc = (await studio.harness.snapshot(CuratorDoc, BG))!;
      return { settled: doc.judgments![id]!, sample: doc.samples!["s1"]! };
    };

    // 1. Missing legacy judgment.environment: NEVER backfill from liveEnv (env2) or clear needsRevalidation
    const rMissing = await runScenario("j-env-missing", undefined, env2);
    assert.ok(rMissing.settled.settled !== undefined);
    assert.equal(rMissing.sample.checkCount, 1);
    assert.deepEqual(rMissing.sample.lastVerifiedEnv, env1);
    assert.deepEqual(rMissing.sample.needsRevalidation?.reasons, ["model_changed"]);

    // 2. Incomplete persisted environment (engineVersion='unavailable'): NEVER clear needsRevalidation
    const rIncomplete = await runScenario("j-env-unavailable", envUnavailable, env2);
    assert.deepEqual(rIncomplete.sample.lastVerifiedEnv, env1);
    assert.deepEqual(rIncomplete.sample.needsRevalidation?.reasons, ["model_changed"]);

    // 3. Omitted deps.environment callback: cannot verify live env -> NEVER clear needsRevalidation
    const rOmitted = await runScenario("j-env-omitted-cb", env2, "omit");
    assert.deepEqual(rOmitted.sample.lastVerifiedEnv, env1);
    assert.deepEqual(rOmitted.sample.needsRevalidation?.reasons, ["model_changed"]);

    // 4. deps.environment() returns undefined: must NOT crash and MUST keep needsRevalidation & prior lastVerifiedEnv
    const rUndef = await runScenario("j-env-undef-cb", env2, undefined);
    assert.deepEqual(rUndef.sample.lastVerifiedEnv, env1);
    assert.deepEqual(rUndef.sample.needsRevalidation?.reasons, ["model_changed"]);

    // 5. Historical env2 vs drifted live env3: NEVER stamp env2 or clear needsRevalidation under newer env3
    const rDrifted = await runScenario("j-env-drifted", env2, env3);
    assert.deepEqual(rDrifted.sample.lastVerifiedEnv, env1);
    assert.deepEqual(rDrifted.sample.needsRevalidation?.reasons, ["model_changed"]);

    // 6. Complete persisted env2 matching complete live env2: stamps env2 and clears needsRevalidation
    const rMatch = await runScenario("j-env-match", env2, env2);
    assert.deepEqual(rMatch.sample.lastVerifiedEnv, env2);
    assert.equal(rMatch.sample.needsRevalidation, undefined);
  } finally {
    await studio.close();
  }
});

test("C4BV2-01: 2-stage OBF [2, 4] interim milestone seals cleanly without self-deadlock and preserves sibling stopping tuples", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("ok")), "c4bv2-obf-2stage");
  try {
    const now = 1_750_000_000_000;
    const judgeId = "faux/faux-1@judges-v";
    const cases = ["c1", "c2", "c3", "c4"].map((id) => ({
      case: id,
      capture: `art-${id}`,
      node: "research-assistant",
      family: "research-assistant:delivery",
      defect: { what: "Missed PIT check", node: "research-assistant", component: "hard" as const },
    }));
    const openJudgment = {
      id: "j-obf-2stage",
      kind: "cumulative" as const,
      gain: true as const,
      started: now - 1000,
      judge: judgeId,
      poolIdentity: "pool-obf-2stage",
      arms: { parent: { a: { kind: "skill", version: "v1" } }, candidate: { a: { kind: "skill", version: "v2" } } },
      cases,
      runs: {} as Record<string, { hard: number; checks: { references: boolean | null }; forbidden: Record<string, number>; answer: string; fixed?: number }>,
      readings: {} as Record<string, number>,
      excluded: {},
      spent: 0,
      budget: 320,
    };
    const tuple = stoppingTupleOf(openJudgment);
    const key = stoppingTupleKey(tuple);
    const siblingKey = "sibling-tuple-preserved";

    const fakeCapture = {
      transcript: {
        node: "research-assistant",
        input_count: 1,
        input: "Check PIT",
        process: "Answered.",
        answer: "Done.",
        execution: {
          model: { provider: "faux", modelId: "faux-1" },
          thinking: "off",
          instructions: playbookText("Be accurate."),
          extensions: ["skills"],
          binding: { kind: "workspace", node: "research-assistant", mounts: [], toolsOff: [] },
        },
      },
    };
    const wrappedEngine = Object.assign(Object.create(studio.engine), {
      experience: async () => fakeCapture,
      trial: async () => "art-trial-obf",
      assets: async () => [],
      organization: async () => ({ version: "org-v1", root: "research-assistant", nodes: [{ id: "research-assistant", name: "Research Assistant" }], skills: [], tree: { nodes: { "research-assistant": { parent: null, mounts: [] } } } }),
    }) as EngineClient;

    let judgeCall = 0;
    const judgeModels = {
      getModel: () => ({}),
      completeSimple: async () => {
        judgeCall += 1;
        // judge() runs forward then reversed order; agree that parent has shortfall and candidate fixed it.
        const args = judgeCall % 2 === 1
          ? { first: "yes", second: "no", worse: "first", reasons: "fixed" }
          : { first: "no", second: "yes", worse: "second", reasons: "fixed" };
        return { content: [{ type: "toolCall", name: "record_replay", arguments: args }] };
      },
    } as unknown as Models;

    const judgments = new Judgments({
      harness: studio.harness,
      engine: wrappedEngine,
      replays: (): ReplayDependencies => ({
        engine: wrappedEngine,
        models: judgeModels,
        judge: () => ({ provider: "faux", modelId: "faux-1", thinking: "off" }),
        sandbox: async () => ({ process: "ok", answer: "fixed answer", reads: [], limited: false, unresolved: null }),
      }),
      place: withPlaybook,
      judge: () => judgeId,
      now: () => now,
    });

    await studio.harness.commit(async (tx) => {
      const doc = await tx.doc(CuratorDoc);
      doc.reference = { manifest: openJudgment.arms.parent, at: now - 5000, by: "test", reason: "ref" };
      doc.noise = { [judgeId]: noiseOf(Array(20).fill(0), judgeId) };
      doc.judgments = { [openJudgment.id]: openJudgment };
      doc.stopping = {
        [siblingKey]: {
          tupleKey: siblingKey,
          tuple: { ...tuple, casePoolHash: "sibling" },
          unpreregisteredPeeks: 0,
          peekHistory: [],
        },
      };
      registerStoppingPlan(doc.stopping, tuple, { method: "obf", alpha: 0.05, milestones: [2, 4] }, now - 1000);
    }, BG);

    // Step 4 pairs (2 cases x 2 repeats) -> hits interim milestone n=2 and seals milestone 0 cleanly (no self-deadlock!)
    for (let i = 0; i < 4; i += 1) assert.equal(await judgments.checkOnce(), true);
    const midDoc = (await studio.harness.snapshot(CuratorDoc, BG))!;
    const midRec = midDoc.stopping![key]!;
    assert.ok(midRec.plan!.milestones[0]!.sealedAt !== undefined, "interim milestone 0 (n=2) MUST be sealed");
    assert.equal(midRec.plan!.milestones[1]!.sealedAt, undefined, "final milestone 1 (n=4) MUST still be unsealed");
    assert.equal(midDoc.judgments![openJudgment.id]!.settled, undefined, "n=2 did not cross OBF/minPooled, so judgment continues");

    // Step remaining 4 pairs + 1 settle call -> settles at n=4 cleanly with ZERO optional_stopping_violation!
    for (let i = 0; i < 5; i += 1) assert.equal(await judgments.checkOnce(), true);
    const endDoc = (await studio.harness.snapshot(CuratorDoc, BG))!;
    const settled = endDoc.judgments![openJudgment.id]!;
    assert.ok(settled.settled !== undefined, "judgment MUST settle after final milestone n=4");
    assert.equal(
      settled.verdict!.reasons.some((r) => r.includes("optional_stopping_violation")),
      false,
      `2-stage OBF must NOT self-deadlock: ${settled.verdict!.reasons.join("; ")}`,
    );
    assert.ok(endDoc.stopping![key]!.plan!.milestones[1]!.sealedAt !== undefined, "final milestone 1 (n=4) MUST be sealed");
    assert.ok(endDoc.stopping![siblingKey], "single-key atomic commit MUST preserve sibling stopping tuples");
  } finally {
    await studio.close();
  }
});

test("C4BV3-05: advancePlan() exclusion paths seal interim OBF milestone (no deadlock) & poolIdentity stays invariant under 20->30 pool growth", async () => {
  // 1) Stable poolIdentity invariance under natural pool growth (20 -> 30 samples)
  const idA = stablePoolIdentity({ kind: "cumulative", gain: true, node: "", consolidation: false });
  const idB = stablePoolIdentity({ kind: "cumulative", gain: true, node: "", consolidation: false });
  assert.equal(idA, idB);
  const pkgA = stablePoolIdentity({ kind: "package", gain: false, node: "agent-a", consolidation: false });
  const pkgB = stablePoolIdentity({ kind: "package", gain: false, node: "agent-b", consolidation: false });
  assert.notEqual(pkgA, pkgB);

  const studio = await openStudio(fixture, scriptedModels(() => say("ok")), "c4bv3-advanceplan-pool");
  try {
    const now = 1_760_000_000_000;
    const judgeId = "faux/faux-1@judges-v";
    const parentManifest = { a: { kind: "skill", version: "v1" } };
    const candidateManifest = { a: { kind: "skill", version: "v2" } };

    // Live Judgments pool-growth invariance: open cumulative judgment with 20 samples vs 30 samples -> identical poolIdentity & stoppingTupleKey!
    const liveEng = Object.assign(Object.create(studio.engine), {
      assets: async () => [{ id: "a", kind: "skill", version: "v2", status: "active" }],
      proposals: async () => [],
      assetActivations: async () => [{ asset_id: "a", version: "v2", at: (now - 1000) / 1000 }],
      organization: async () => ({ version: "org-v1", root: "research-assistant", nodes: [{ id: "research-assistant", name: "Research Assistant" }], skills: [], tree: { nodes: { "research-assistant": { parent: null, mounts: [] } } } }),
    }) as EngineClient;
    const openAtPoolSize = async (n: number, atNow: number) => {
      await studio.harness.commit(async (tx) => {
        const doc = await tx.doc(CuratorDoc);
        doc.reference = { manifest: parentManifest, at: atNow - 30 * 86_400_000, by: "test", reason: "ref" };
        doc.noise = { [judgeId]: noiseOf(Array(20).fill(0), judgeId) };
        doc.judgments = {};
        doc.samples = Object.fromEntries(
          Array.from({ length: n }, (_, i) => [
            `s${i}`,
            { ...sample(`s${i}`, atNow - 5000 - i, "research-assistant", "delivery"), defect: { what: "Missed check", node: "research-assistant", component: "hard" as const } },
          ]),
        );
      }, BG);
      const j = new Judgments({
        harness: studio.harness,
        engine: liveEng,
        replays: () => { throw new Error("not running pairs"); },
        place: withPlaybook,
        judge: () => judgeId,
        now: () => atNow,
      });
      assert.equal(await j.checkOnce(), true);
      const opened = Object.values((await studio.harness.snapshot(CuratorDoc, BG))!.judgments ?? {})[0]!;
      return { poolIdentity: opened.poolIdentity, tupleKey: stoppingTupleKey(stoppingTupleOf(opened)) };
    };
    const at20 = await openAtPoolSize(20, now);
    const at30 = await openAtPoolSize(30, now + 1000);
    assert.equal(at20.poolIdentity, at30.poolIdentity, "adding samples 20->30 MUST NOT change cumulative poolIdentity");
    assert.equal(at20.tupleKey, at30.tupleKey, "adding samples 20->30 MUST NOT change stopping 5-tuple key");

    // 2) advancePlan() exclusion paths (both `"reason" in paired` AND budget-remaining exclusion) seal interim milestone n=2 without deadlock!
    for (const mode of ["paired_reason", "budget_exhausted"] as const) {
      const jId = `j-plan-excl-${mode}`;
      const cases = [
        { case: "p1", capture: "art-p1", node: "research-assistant", family: "research-assistant:delivery", plan: true as const },
        { case: "p2", capture: "art-p2", node: "research-assistant", family: "research-assistant:delivery", plan: true as const },
        { case: "c3", capture: "art-c3", node: "research-assistant", family: "research-assistant:delivery" },
        { case: "c4", capture: "art-c4", node: "research-assistant", family: "research-assistant:delivery" },
      ];
      const openJudgment = {
        id: jId,
        kind: "cumulative" as const,
        gain: true as const,
        started: now - 500,
        judge: judgeId,
        poolIdentity: `pool-${mode}`,
        arms: { parent: parentManifest, candidate: candidateManifest },
        cases,
        runs: {},
        readings: {},
        excluded: {},
        spent: mode === "budget_exhausted" ? 316 : 0, // PLAN_RUNS=8 -> 316+8 > 320 triggers L579 exclusion; still leaves 4 runs for c3/c4 if needed
        budget: 320,
      };
      const tuple = stoppingTupleOf(openJudgment);
      const key = stoppingTupleKey(tuple);
      const wrappedEngine = Object.assign(Object.create(studio.engine), {
        experience: async () => undefined, // forces planPair -> { reason: ... } for paired_reason mode & step exclusion for c3/c4!
        trial: async () => "art-trial-plan-excl",
        assets: async () => [],
        organization: async () => ({ version: "org-v1", root: "research-assistant", nodes: [{ id: "research-assistant", name: "Research Assistant" }], skills: [], tree: { nodes: { "research-assistant": { parent: null, mounts: [] } } } }),
      }) as EngineClient;
      const judgments = new Judgments({
        harness: studio.harness,
        engine: wrappedEngine,
        replays: (): ReplayDependencies => ({
          engine: wrappedEngine,
          models: { getModel: () => ({}), completeSimple: async () => ({ content: [] }) } as unknown as Models,
          judge: () => ({ provider: "faux", modelId: "faux-1", thinking: "off" }),
          sandbox: async () => ({ process: "ok", answer: "ok", reads: [], limited: false, unresolved: null }),
        }),
        place: withPlaybook,
        judge: () => judgeId,
        now: () => now + 5000,
      });

      await studio.harness.commit(async (tx) => {
        const doc = await tx.doc(CuratorDoc);
        doc.reference = { manifest: parentManifest, at: now - 5000, by: "test", reason: "ref" };
        doc.noise = { [judgeId]: noiseOf(Array(20).fill(0), judgeId) };
        doc.judgments = { [jId]: openJudgment };
        doc.stopping = {};
        registerStoppingPlan(doc.stopping, tuple, { method: "obf", alpha: 0.05, milestones: [2, 4] }, now - 500);
      }, BG);

      // Exclude p1 and p2 via advancePlan() -> MUST immediately seal interim milestone 0 (n=2)!
      assert.equal(await judgments.checkOnce(), true);
      assert.equal(await judgments.checkOnce(), true);
      const midDoc = (await studio.harness.snapshot(CuratorDoc, BG))!;
      assert.ok(midDoc.stopping![key]!.plan!.milestones[0]!.sealedAt !== undefined, `${mode}: advancePlan() exclusion MUST seal interim milestone n=2`);
      assert.equal(midDoc.stopping![key]!.plan!.milestones[1]!.sealedAt, undefined);

      // Exclude c3 & c4, then settle at n=4 -> ZERO optional_stopping_violation deadlock!
      for (let i = 0; i < 3; i += 1) await judgments.checkOnce();
      const endDoc = (await studio.harness.snapshot(CuratorDoc, BG))!;
      const settled = endDoc.judgments![jId]!;
      assert.ok(settled.settled !== undefined, `${mode}: judgment must settle cleanly`);
      assert.equal(
        settled.verdict!.reasons.some((r) => r.includes("optional_stopping_violation")),
        false,
        `${mode}: must NOT deadlock with optional_stopping_violation (${settled.verdict!.reasons.join("; ")})`,
      );
    }
  } finally {
    await studio.close();
  }
});
