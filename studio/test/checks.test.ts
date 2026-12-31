// The platform's checks: a candidate from learning or research is reviewed in the background before the user sees it.
// One that passes waits for the user; a learned one with fixable problems goes back for a revision, at most twice; nothing
// is declined by the checks. A learned one whose review passed is replayed once on the work it came from, and one the
// replay shows did not correct what went wrong is checked as not passed and revised. Builds are left alone.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { EngineClient, ProposalItem } from "../src/engine/client.ts";
import { ProposalChecks, type ReplayPlan } from "../src/learning/checks.ts";
import type { ReplayVerdict } from "../src/learning/replay.ts";
import { call, scriptedModels } from "./support.ts";

const candidate = (id: string, source: string, name: string, reviewed = false, round = 0, kind = "skill"): ProposalItem =>
  ({ revision: { round, running: false }, id, source, asset_id: id, parent_version: null, candidate_version: "v", asset: { kind, name, scope: "drafting studies", content: { instructions: "Confirm costs first." } }, parent: null, rationale: "The user asked for it.", refs: [], state: "draft", review: null, reviews: reviewed ? [{ artifact_id: "r0", reviewer: "x", passed: true, findings: [] }] : [], distinct_from: [], created: 0 }) as unknown as ProposalItem;

test("candidates are checked in the background; fixable ones go back for a revision and none is declined", async () => {
  const waiting = [
    candidate("p-good", "study-learn1", "Good skill"),
    candidate("p-bad", "study-learn2", "Bad skill"),
    candidate("p-late", "study-learn4", "Bad skill twice revised", false, 2),
    candidate("p-strategy", "study-research5", "Bad strategy", false, 0, "strategy"),
    candidate("p-build", "build-7", "Built agent"),
    candidate("p-done", "study-learn3", "Reviewed skill", true),
  ];
  const refined: string[] = [];
  const declined: string[] = [];
  const reviewed: string[] = [];
  const replayed: string[] = [];
  const engine = {
    // Nothing learned here is in force yet, so no draft has fallen behind.
    assetHistory: async () => ({ active: null, versions: [] }),
    organization: async () => ({ nodes: [], skills: [], tree: { nodes: {} } }),
    proposals: async () => waiting.filter((item) => !reviewed.includes(item.id) && !declined.includes(item.id) && !replayed.includes(item.id)),
    brief: async () => ({}),
    recordReplay: async (id: string) => (replayed.push(id), {}),
    proposalEvidence: async () => [],
    readSkill: async (ref: string, _part: string | undefined, _offset: number, proposalId: string) => {
      assert.equal(ref, `${waiting.find((item) => item.id === proposalId)!.asset_id}@v`);
      return { files: ["SKILL.md"] };
    },
    reviewProposal: async (id: string) => (reviewed.push(id), `review-${id}`),
    decideProposal: async (id: string, review: string, approve: boolean) => (approve ? null : declined.push(id), { proposal_id: id, state: approve ? "adopted" : "rejected", version: review }),
  } as unknown as EngineClient;
  const models = scriptedModels(({ text }) => call("record_review", { passed: text.includes("Good skill"), findings: [{ aspect: "usefulness", verdict: text.includes("Good skill") ? "pass" : "fail", reasons: "Checked." }] }));
  const checks = new ProposalChecks(
    engine,
    models,
    () => ({ provider: "faux", modelId: "faux-1", thinking: "off" }),
    async (proposal) => (refined.push(proposal.id), true),
    async (proposal, capture, role) => ({ role, capture, status: proposal.id === "p-done" ? "not_corrected" : "corrected", scope: "The member's task ran again.", reasons: "Compared." }),
    async () => ({ sources: ["art-source"], held: null, protect: [], grounded: true }),
  );
  while (await checks.checkOnce());
  assert.deepEqual(reviewed.sort(), ["p-bad", "p-done", "p-good", "p-late", "p-strategy"], "unreviewed candidates from studies are checked, and a replay that did not correct is a failing check");
  assert.deepEqual(replayed, ["p-done"], "a learned candidate whose review passed is replayed once");
  assert.deepEqual(refined, ["p-bad", "p-done"], "a learned candidate with fixable problems, or one its replay did not show correcting, goes back for a revision, until its second");
  assert.deepEqual(declined, [], "the checks never decline: the rest stay for the user, not offered");
});

test("a learned change to the organization is learned again on the version in force once the user changes it", async () => {
  const change = { ...candidate("p-org", "study-learn9", "How reading is handed back", true, 0, "organization"), parent_version: "o1" } as ProposalItem;
  const revised: [string, string | undefined][] = [];
  let version = "o1";
  const engine = {
    // Nothing learned here is in force yet, so no draft has fallen behind.
    assetHistory: async () => ({ active: null, versions: [] }),
    proposals: async () => [change],
    brief: async () => ({}),
    organization: async () => ({ version }),
    recordReplay: async () => ({}),
    reviewProposal: async () => "review",
  } as unknown as EngineClient;
  const models = scriptedModels(() => call("record_review", { passed: true, findings: [{ aspect: "evidence", verdict: "pass", reasons: "Checked." }] }));
  const checks = new ProposalChecks(engine, models, () => ({ provider: "faux", modelId: "faux-1", thinking: "off" }), async (proposal, objective) => (revised.push([proposal.id, objective]), true), async (_proposal, capture, role) => ({ role, capture, status: "not_replayed", scope: "Nothing was replayed", reasons: "Test." }), async () => ({ sources: ["art-source"], held: null, protect: [], grounded: true }));
  await checks.checkOnce();
  assert.deepEqual(revised, [], "on the version it was learned on, it waits as it is");
  version = "o2";
  await checks.checkOnce();
  await checks.checkOnce();
  assert.equal(revised.length, 1, "once for each change of the organization");
  assert.match(revised[0]![1] ?? "", /organization changed/);
});

test("a learned candidate is replayed on its sources, a held-out case and work that went well, stopping at the first that fails", async () => {
  const outcomes = async (plan: ReplayPlan, status: Record<string, ReplayVerdict["status"]>, needed: number | "unfit" | null = null, applies: Record<string, NonNullable<ReplayVerdict["applies"]>> = {}) => {
    const ran: string[] = [];
    const failed: string[] = [];
    const noted: string[] = [];
    const revised: string[] = [];
    const item = { ...candidate("p-1", "study-learn1", "Good skill", true, 0), reviews: [{ artifact_id: "r", reviewer: "x", passed: true, findings: [] }] } as unknown as ProposalItem;
    const engine = {
      // Nothing learned here is in force yet, so no draft has fallen behind.
      assetHistory: async () => ({ active: null, versions: [] }),
      proposals: async () => [item],
      brief: async () => ({}),
      recordReplay: async () => ({}),
      reviewProposal: async (_id: string, body: { passed: boolean; findings: { reasons: string }[] }) => ((body.passed ? noted : failed).push(body.findings[0]!.reasons), "review"),
    } as unknown as EngineClient;
    const models = scriptedModels(() => call("record_review", { passed: true, findings: [{ aspect: "evidence", verdict: "pass", reasons: "Checked." }] }));
    const checks = new ProposalChecks(engine, models, () => ({ provider: "faux", modelId: "faux-1", thinking: "off" }), async (proposal) => (revised.push(proposal.id), true), async (_proposal, capture, role) => (ran.push(`${role}:${capture}`), { role, capture, status: status[`${role}:${capture}`] ?? "undetermined", scope: "Ran again.", reasons: "Compared.", ...(applies[`${role}:${capture}`] ? { applies: applies[`${role}:${capture}`] } : {}) }), async () => plan, async () => needed);
    await checks.checkOnce();
    return { ran, failed, noted, revised };
  };
  const plan = { sources: ["s1", "s2", "s3", "s4"], held: "h", protect: ["p1", "p2"], grounded: true };
  const passed = await outcomes(plan, { "source:s1": "corrected", "held_out:h": "corrected", "protection:p1": "kept" });
  assert.deepEqual(passed.ran, ["source:s1", "source:s2", "source:s3", "held_out:h", "protection:p1", "protection:p2"], "three sources at most, then the held-out case, then each protection sample");
  assert.equal(passed.noted.length, 0, "unestablished protection fails closed with passed: false (C4-TDD-RSI-02)");
  assert.match(passed.failed[0] ?? "", /On 1 of the 2 pieces of work that went well before that ran, the judge could not tell whether the change did worse\./, "a protection the judge could not tell on fails closed");
  const clean = await outcomes(plan, { "source:s1": "corrected", "source:s2": "corrected", "source:s3": "corrected", "held_out:h": "corrected", "protection:p1": "kept", "protection:p2": "kept" });
  assert.deepEqual(clean.noted, ["4 of 4 replays showed the fix, and the change kept the 2 pieces of work that went well before it ran on."], "a sequence that passed concludes too");
  // Only protections that ran are claimed (§216).
  const unrun = await outcomes(plan, { "source:s1": "corrected", "source:s2": "corrected", "source:s3": "corrected", "held_out:h": "corrected", "protection:p1": "not_replayed", "protection:p2": "not_replayed" });
  assert.deepEqual(unrun.noted, ["4 of 4 replays showed the fix, and none of the work that went well before could run again to check it against."]);
  // Which of them had the situation the change is for (§217): only those show it does no harm where it acts.
  const kept = { "source:s1": "corrected", "source:s2": "corrected", "source:s3": "corrected", "held_out:h": "corrected", "protection:p1": "kept", "protection:p2": "kept" } as const;
  const acting = await outcomes(plan, kept, null, { "protection:p1": "yes", "protection:p2": "no" });
  assert.deepEqual(acting.noted, ["4 of 4 replays showed the fix, and the change kept the 2 pieces of work that went well before it ran on, 1 of which had the situation the change is for."]);
  const elsewhere = await outcomes(plan, kept, null, { "protection:p1": "no", "protection:p2": "no" });
  assert.deepEqual(elsewhere.noted, ["4 of 4 replays showed the fix, and the change kept the 2 pieces of work that went well before it ran on, none of which had the situation the change is for, so they show only that the change leaves other work alone."]);
  const broken = await outcomes(plan, { "source:s1": "corrected", "source:s2": "not_corrected" });
  assert.deepEqual(broken.ran, ["source:s1", "source:s2", "source:s3"], "a source that did not correct stops the held-out and protection replays");
  assert.equal(broken.failed.length, 1);
  const regressed = await outcomes(plan, { "source:s1": "corrected", "held_out:h": "undetermined", "protection:p1": "regressed" });
  assert.match(regressed.failed[0] ?? "", /made something worse/, "worse on work that went well fails the candidate");
  assert.equal(regressed.ran.at(-1), "protection:p1", "and stops the protection samples after it");
  const weak = await outcomes({ ...plan, grounded: false }, { "source:s1": "corrected", "held_out:h": "undetermined" });
  assert.match(weak.failed[0] ?? "", /platform's own reading/, "with only the evaluator's reading, the held-out case must show the fix");
  assert.deepEqual(weak.revised, ["p-1"], "what a replay showed, a revision answers");
  // Seen in the real-model chain (§44.7): model-only evidence from work that cannot run again by itself.
  const untestable = await outcomes({ sources: ["s1"], held: null, protect: ["p1"], grounded: false }, { "source:s1": "not_replayed" });
  assert.match(untestable.failed[0] ?? "", /no replay showed the fix\. The work it was learned from cannot run again by itself, so it waits for new evidence instead of a revision\./);
  assert.deepEqual([untestable.revised, untestable.ran], [[], ["source:s1"]], "no revision would meet anything else");
  const weakNoHeld = await outcomes({ sources: ["s1"], held: null, protect: [], grounded: false }, { "source:s1": "corrected" });
  assert.deepEqual(weakNoHeld.failed, [], "with no held-out case, a source that showed the fix is enough");
  // With the replay judge's noise measured (§44.3): as many replays as it needs must show the fix.
  const measured = await outcomes(plan, { "source:s1": "corrected", "held_out:h": "corrected", "protection:p1": "kept", "protection:p2": "kept" }, 2);
  assert.deepEqual(measured.failed, [], "two that showed the fix with clean protections meet a bar of two");
  const short = await outcomes(plan, { "source:s1": "corrected", "held_out:h": "undetermined" }, 2);
  assert.match(short.failed[0] ?? "", /1 of 4 replays showed the fix; the replay judge's measured noise needs 2/);
  assert.ok(!short.ran.some((item) => item.startsWith("protection")), "and the protection samples are not run");
  const unfit = await outcomes(plan, { "source:s1": "corrected", "source:s2": "corrected", "source:s3": "corrected", "held_out:h": "corrected" }, "unfit");
  assert.match(unfit.failed[0] ?? "", /too high for any number of replays/, "a judge too noisy to tell a fix from chance accepts nothing");
  // The bar reads the replays that ran: work that cannot run again by itself leaves the fix unestablished -> passed: false (C4-TDD-RSI-02).
  const none = await outcomes({ sources: ["s1"], held: "h", protect: [], grounded: true }, { "source:s1": "not_replayed", "held_out:h": "not_replayed" }, 2);
  assert.deepEqual([none.noted, none.failed], [[], ["No replay could run; the replay judge's measured noise needs 2 to tell a fix from chance, so the fix is not established."]]);
  const one = await outcomes({ sources: ["s1"], held: "h", protect: [], grounded: true }, { "source:s1": "corrected", "held_out:h": "not_replayed" }, 2);
  assert.deepEqual([one.noted, one.failed], [[], ["1 of the 1 replay that could run showed the fix; the replay judge's measured noise needs 2 to tell a fix from chance, so the fix is not established."]]);
  // A revision told of its held-out case's failure replays that case as a check (§50); unestablished fails closed (C4-TDD-RSI-02).
  const told = await outcomes({ sources: ["h", "s1"], held: null, protect: [], grounded: true, told: ["h"] }, { "source:h": "corrected", "source:s1": "corrected" });
  assert.deepEqual([told.noted, told.failed], [[], ["The case held out to validate it was shown to this revision when it failed, so its replay is a check, not the validation."]]);
  const unmeasured = await outcomes({ sources: ["s1"], held: null, protect: [], grounded: true }, { "source:s1": "not_replayed" }, "unfit");
  assert.equal(unmeasured.noted.length, 1, "with no noise bar triggered when 0 ran on unfit, recorded cleanly");
});

test("an outage of the judge or the run is no reading: the sequence stops unrecorded and resumes where it stopped", async () => {
  // As the RSI design's STD-03 has it: an infrastructure failure is not a quality result (§50).
  const recorded: string[] = [];
  const reviews: string[] = [];
  let item = { ...candidate("p-1", "study-learn1", "Good skill", true), replays: [] } as unknown as ProposalItem;
  const engine = {
    assetHistory: async () => ({ active: null, versions: [] }),
    proposals: async () => [item],
    brief: async () => ({}),
    recordReplay: async (_id: string, verdict: ReplayVerdict) => {
      recorded.push(`${verdict.role}:${verdict.status}`);
      item = { ...item, replays: [...(item.replays ?? []), verdict] } as unknown as ProposalItem;
      return {};
    },
    reviewProposal: async (_id: string, body: { reviewer: string; passed: boolean; findings: { verdict: string }[] }) => {
      reviews.push(body.findings[0]!.verdict);
      item = { ...item, reviews: [...item.reviews, { artifact_id: "r", reviewer: body.reviewer, passed: body.passed, findings: body.findings }] } as unknown as ProposalItem;
      return "review";
    },
  } as unknown as EngineClient;
  const models = scriptedModels(() => call("record_review", { passed: true, findings: [{ aspect: "evidence", verdict: "pass", reasons: "Checked." }] }));
  let outage = true;
  const ran: string[] = [];
  const allowance: number[] = [];
  const replay = async (_proposal: ProposalItem, capture: string, role: ReplayVerdict["role"]): Promise<ReplayVerdict> => {
    ran.push(`${role}:${capture}`);
    if (role === "held_out" && outage) return { role, capture, status: "unavailable", scope: "", reasons: "The judge could not run" };
    return { role, capture, status: role === "protection" ? "kept" : "corrected", scope: "Ran again.", reasons: "Compared." };
  };
  const checks = new ProposalChecks(engine, models, () => ({ provider: "faux", modelId: "faux-1", thinking: "off" }), async () => true, replay, async () => ({ sources: ["s1"], held: "h", protect: ["p1"], grounded: true }), async () => 2, async needed => { allowance.push(needed); return true; });
  await checks.checkOnce();
  assert.deepEqual(recorded, ["source:corrected"], "the outage left no verdict behind");
  assert.deepEqual(reviews, [], "and no conclusion: the judge read nothing");
  outage = false;
  await checks.checkOnce();
  assert.deepEqual(ran, ["source:s1", "held_out:h", "held_out:h", "protection:p1"], "it resumed at the held-out case; the source that ran was read, not run again");
  assert.deepEqual(reviews, ["passed"]);
  assert.deepEqual(allowance, [6, 4], "recorded source work does not consume the next allowance again");
  await checks.checkOnce();
  assert.equal(ran.length, 4, "a concluded sequence is not run again");
});

test("a joint pair is replayed once both passed review, with both in place, and both record what it showed", async () => {
  const member = { ...candidate("p-member", "study-learn7", "Reader Playbook", true, 0, "playbook"), joint: { id: "pair:p-group", kind: "pair", members: ["p-group"] } } as ProposalItem;
  const group = { ...candidate("p-group", "study-learn7", "Reader handoff", false, 0, "organization"), joint: { id: "pair:p-group", kind: "pair", members: ["p-member"] } } as ProposalItem;
  const recorded: string[] = [];
  const partners: (string | undefined)[] = [];
  const engine = {
    // Nothing learned here is in force yet, so no draft has fallen behind.
    assetHistory: async () => ({ active: null, versions: [] }),
    proposals: async () => [member, group],
    brief: async () => ({}),
    organization: async () => ({ version: null }),
    recordReplay: async (id: string) => (recorded.push(id), {}),
    reviewProposal: async () => "review",
  } as unknown as EngineClient;
  const models = scriptedModels(() => call("record_review", { passed: true, findings: [{ aspect: "evidence", verdict: "pass", reasons: "Checked." }] }));
  const checks = new ProposalChecks(engine, models, () => ({ provider: "faux", modelId: "faux-1", thinking: "off" }), async () => true, async (proposal, capture, role, partner) => (partners.push(partner?.id), { role, capture, status: "corrected", scope: "Ran together.", reasons: "Fixed." }), async () => ({ sources: ["s1"], held: null, protect: [], grounded: true }));
  // The organization change has no review yet: the pair waits, and that review comes first.
  await checks.checkOnce();
  assert.deepEqual(partners, [], "nothing is replayed while one of the pair is unreviewed");
  group.reviews = [{ artifact_id: "r1", reviewer: "x", passed: true, findings: [] }] as ProposalItem["reviews"];
  await checks.checkOnce();
  assert.deepEqual(partners, ["p-member"], "replayed once, with its pair");
  assert.deepEqual(recorded.sort(), ["p-group", "p-member"], "each records the same replay");
});

test("a waiting candidate is learned again once when the other layer changed for the same agents", async () => {
  const playbook = { ...candidate("p-pb", "study-learn8", "Reader Playbook", true, 0, "playbook"), asset_id: "playbook-agent-reader", parent_version: "b1", replays: [{}] } as unknown as ProposalItem;
  const revised: string[] = [];
  let active = "o1";
  const versions = {
    o1: { "research-assistant": { parent: null, routing: "" }, "agent-reader": { parent: "research-assistant", handoff: null }, "agent-other": { parent: "research-assistant" } },
    o2: { "research-assistant": { parent: null, routing: "" }, "agent-reader": { parent: "research-assistant", handoff: null }, "agent-other": { parent: null } },
    o3: { "research-assistant": { parent: null, routing: "" }, "agent-reader": { parent: "research-assistant", handoff: { brief: "", returns: "Coverage." } }, "agent-other": { parent: null } },
  } as Record<string, unknown>;
  const engine = {
    proposals: async () => [playbook],
    organization: async () => ({ version: active }),
    brief: async () => ({ request: { asset_ids: ["organization@o1", "playbook-agent-reader@b1"] } }),
    // The organization moves on; the reader's Playbook stays at the version the candidate was learned on.
    assetHistory: async (id: string) => (id === "organization" ? { active, versions: Object.entries(versions).map(([version, nodes]) => ({ version, active: version === active, asset: { content: { nodes } } })) } : { active: "b1", versions: [] }),
    recordReplay: async () => ({}),
    reviewProposal: async () => "review",
  } as unknown as EngineClient;
  const models = scriptedModels(() => call("record_review", { passed: true, findings: [] }));
  const checks = new ProposalChecks(engine, models, () => ({ provider: "faux", modelId: "faux-1", thinking: "off" }), async (_proposal, objective) => (revised.push(objective ?? ""), true), async (_proposal, capture, role) => ({ role, capture, status: "not_replayed", scope: "x", reasons: "x" }), async () => ({ sources: [], held: null, protect: [], grounded: true }));
  active = "o2";
  await checks.checkOnce();
  assert.deepEqual(revised, [], "a change elsewhere in the organization leaves it as it is");
  active = "o3";
  await checks.checkOnce();
  await checks.checkOnce();
  assert.equal(revised.length, 1, "learned again once, for the change to its own line");
  assert.match(revised[0]!, /the organization around agent-reader/);
});

test("a candidate's replays start only when all of them fit in the day's runs, and wait for the next day otherwise", async () => {
  const waiting = [candidate("p-ready", "study-learn1", "Reviewed skill", true)];
  const replayed: string[] = [];
  const asked: number[] = [];
  let plans = 0;
  const engine = {
    // Nothing learned here is in force yet, so no draft has fallen behind.
    assetHistory: async () => ({ active: null, versions: [] }),
    proposals: async () => waiting.filter((item) => !replayed.includes(item.id)),
    brief: async () => ({}),
    recordReplay: async (id: string) => (replayed.push(id), {}),
    reviewProposal: async () => "review",
  } as unknown as EngineClient;
  let room = false;
  const checks = new ProposalChecks(
    engine,
    scriptedModels(() => call("record_review", { passed: true, findings: [] })),
    () => ({ provider: "faux", modelId: "faux-1", thinking: "off" }),
    async () => true,
    async (_proposal, capture, role) => ({ role, capture, status: "corrected", scope: "Ran again.", reasons: "Compared." }),
    async () => (plans++, { sources: ["art-1", "art-2"], held: "art-3", protect: ["art-4"], grounded: true }),
    async () => null,
    async (needed) => (asked.push(needed), room),
  );
  assert.equal(await checks.checkOnce(), false);
  assert.deepEqual([replayed, asked], [[], [8]], "two sources, a held-out case and a protection sample, each run twice");
  assert.equal(await checks.checkOnce(), false);
  assert.equal(plans, 1, "the rest of the day waits without asking again");
  room = true;
  const next = new ProposalChecks(engine, scriptedModels(() => call("record_review", { passed: true, findings: [] })), () => ({ provider: "faux", modelId: "faux-1", thinking: "off" }), async () => true, async (_proposal, capture, role) => ({ role, capture, status: "corrected", scope: "Ran again.", reasons: "Compared." }), async () => ({ sources: ["art-1"], held: null, protect: [], grounded: true }), async () => null, async () => room);
  assert.equal(await next.checkOnce(), true);
  assert.deepEqual(replayed, ["p-ready"], "with room, its replays run");
});

test("a learned draft of any kind is learned again, once, when the asset it was learned on has changed since", async () => {
  // Platform design §44.5: two candidates of a joint study for one Playbook; adopting one leaves the other behind.
  const behind = { ...candidate("p-entry", "study-joint", "Research Assistant", true, 0, "playbook"), asset_id: "playbook-research-assistant", parent_version: "pb-1" } as ProposalItem;
  const fresh = { ...candidate("p-new", "study-joint", "Page citations"), parent_version: null } as ProposalItem;
  const revised: [string, string | undefined][] = [];
  const engine = {
    proposals: async () => [behind, fresh],
    assetHistory: async (id: string) => ({ id, active: id === "playbook-research-assistant" ? "pb-2" : null, versions: [] }),
    brief: async () => ({}),
  } as unknown as EngineClient;
  const checks = new ProposalChecks(engine, scriptedModels(() => call("record_review", { passed: true, findings: [] })), () => ({ provider: "faux", modelId: "faux-1", thinking: "off" }), async (proposal, objective) => (revised.push([proposal.id, objective]), true), async () => { throw new Error("no replay"); }, async () => ({ sources: [], held: null, protect: [], grounded: true }));
  assert.equal(await checks.checkOnce(), true);
  assert.equal(revised.length, 1);
  assert.equal(revised[0]![0], "p-entry");
  assert.match(revised[0]![1] ?? "", /^Research Assistant changed since this change was learned/);
  await checks.checkOnce();
  assert.equal(revised.length, 1, "once per version it fell behind");
});

test("a first version falls behind when another first version of the same asset is adopted", async () => {
  // Two entries a joint study proposed for an agent with no Playbook yet (platform design §44.7).
  const second = { ...candidate("p-second", "study-joint", "Research Assistant", true, 0, "playbook"), asset_id: "playbook-research-assistant", parent_version: null } as ProposalItem;
  const revised: string[] = [];
  let active: string | null = null;
  const engine = { proposals: async () => [second], assetHistory: async () => ({ active, versions: [] }), brief: async () => ({}) } as unknown as EngineClient;
  const checks = new ProposalChecks(engine, scriptedModels(() => call("record_review", { passed: true, findings: [] })), () => ({ provider: "faux", modelId: "faux-1", thinking: "off" }), async (proposal) => (revised.push(proposal.id), true), async () => { throw new Error("no replay"); }, async () => ({ sources: [], held: null, protect: [], grounded: true }));
  await checks.checkOnce();
  assert.deepEqual(revised, [], "nothing in force yet: it is not behind");
  active = "pb-1";
  await checks.checkOnce();
  assert.deepEqual(revised, ["p-second"]);
});
