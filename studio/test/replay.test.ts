// A learned candidate replayed on the work it came from, with evidence as the engine keeps it: the diagnosis arrives as
// the proposal's projection of it. An organization change whose cause is placed where an agent combined its members'
// hand-backs is replayed there: each member whose line now asks for more hands back again, and the agent combines
// again under its new routing. A skill whose cause is placed on the conversation itself has no handed task to run again.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Models } from "@earendil-works/pi-ai/models";
import type { Message } from "@earendil-works/pi-ai";
import type { EngineClient, ProposalItem } from "../src/engine/client.ts";
import { explainedRoots, firstDivergence, planPair, probeStep, replayable, replayCandidate, replayJoint, rerunOriginal, type SandboxInput } from "../src/learning/replay.ts";
import { ModelBudgetError } from "../src/models/budgets.ts";
import { settledBefore } from "../src/learning/experience.ts";
import { noiseReading } from "../src/learning/curator.ts";
import { PROBES, probeExtension } from "../src/learning/probe.ts";
import type { ExecutionSnapshot } from "../src/agent/documents.ts";

/** A sandbox input as the fakes record it: the task, or the entry a fork submits again. */
const said = (task: SandboxInput) => (typeof task === "string" ? task : `again ${task.again}`);

const execution: ExecutionSnapshot = { model: { provider: "original-provider", modelId: "original-model" }, thinking: "high", instructions: "Preserve claims and their coverage.", extensions: ["skills"], binding: { kind: "workspace", node: "agent-reader", mounts: ["skill-existing@old-version"], toolsOff: [] } };

const finding = (asset: string, stage: string, node: string) => ({
  hypothesis: "The final answer dropped the coverage the reader handed back.",
  owner: "asset",
  status: "supported",
  intervention: "edit", predicts: { change: "The next work of this kind does what the change asks.", not_when: "Work of another kind." },
  content: "routing",
  asset_ids: [asset],
  stage,
  layer: "group",
  node,
});

const capture = {
  execution,
  title: "Read the report",
  node: "research-assistant",
  process: "USER: Read the report and check its claims.\nTOOL CALL work_start Report Reader\nTOOL CALL work_start Data Checker",
  answer: "The report was read in full and all ten claims were checked.",
  units: [
    {
      execution,
      node: "agent-reader",
      input_count: 1,
      input: "Read the report and check its claims.",
      agent: { id: "agent-reader", name: "Report Reader" },
      brief: { objective: "Read the report and check its claims." },
      handoff: { brief: "The report.", returns: "The hypotheses with pages." },
      process: "Read pages 1-4; the appendix has no text layer.",
      returned: "Checked 7 of 10 claims; 8 to 10 are in an unreadable appendix.",
      answer: "Checked 7 of 10 claims; 8 to 10 are in an unreadable appendix.",
    },
    { execution, node: "agent-checker", agent: { id: "agent-checker", name: "Data Checker" }, brief: { objective: "Check the data covers 2018." }, process: "Looked at the data.", returned: "The data starts in 2019.", answer: "The data starts in 2019." },
  ],
};

function deps(diagnosisFinding: object, walked?: object[]) {
  const asked: { system: string; prompt: string }[] = [];
  const engine = {
    // As the engine serves it: the proposal's projection of the diagnosis, saying what it projects.
    proposalEvidence: async () => [
      { ref: "art-projection-1", kind: "evidence_projection", source_kind: "diagnosis", content: JSON.stringify({ source_ref: "art-diagnosis", content: { findings: [diagnosisFinding], ...(walked ? { walked } : {}) } }), shortened: false },
      { ref: "art-projection-2", kind: "evidence_projection", source_kind: "experience_transcript", content: "{}", shortened: false },
    ],
    brief: async () => ({ request: { feedback_refs: ["art-capture"] } }),
    experience: async () => ({ transcript: capture }),
  } as unknown as EngineClient;
  const models = {
    getModel: () => ({}),
    completeSimple: async (_model: unknown, context: { systemPrompt: string; messages: { content: string }[]; tools?: { name: string }[] }) => {
      const prompt = context.messages[0]!.content;
      asked.push({ system: context.systemPrompt, prompt });
      if (context.tools?.some((tool) => tool.name === "record_replay")) {
        // Blind and asked twice: the replayed answer is whichever says how many claims were checked.
        const candidateFirst = /Seven of the ten claims|7 of 10|Net of stamp duty/.test(prompt.split("Answer 2:")[0]!.split("Answer 1:")[1] ?? "");
        return { content: [{ type: "toolCall", name: "record_replay", arguments: { first: candidateFirst ? "no" : "yes", second: candidateFirst ? "yes" : "no", worse: "neither", reasons: "The replayed answer says 7 of 10 claims were checked." } }] };
      }
      if (context.systemPrompt.startsWith("You completed work")) return { content: [{ type: "text", text: "Hypotheses with pages; checked 7 of 10 claims, 8 to 10 unreadable." }] };
      return { content: [{ type: "text", text: "Seven of the ten claims were checked; three are in an appendix that could not be read." }] };
    },
  } as unknown as Models;
  return { asked, deps: { engine, models, judge: () => ({ provider: "faux", modelId: "faux-1", thinking: "off" as const }), sandbox: async () => undefined } };
}

const organization = {
  id: "proposal-org",
  asset_id: "organization",
  source: "study-learning",
  rationale: "Carry each reader's coverage into the answer.",
  asset: {
    kind: "organization",
    name: "Organization",
    content: {
      nodes: {
        "research-assistant": { parent: null, routing: "Say how much of each report your readers covered.", handoff: null },
        "agent-reader": { parent: "research-assistant", routing: "", handoff: { brief: "The report.", returns: "The hypotheses with pages, and how many claims you checked out of how many." } },
        "agent-checker": { parent: "research-assistant", routing: "", handoff: null },
      },
    },
  },
} as unknown as ProposalItem;

test("an organization change whose cause is where the conversation combined its members is replayed there", async () => {
  const { asked, deps: replay } = deps(finding("organization", "synthesis", "research-assistant"));
  const verdict = await replayCandidate(replay, organization, "art-capture");
  assert.equal(verdict.status, "corrected", verdict.reasons);
  assert.match(verdict.scope, /^Report Reader handed back again under the new handoff/, "only the line whose hand-back changed hands back again");
  const combined = asked.find((item) => item.system.includes("You are the agent that handed this work out"))!;
  assert.match(combined.system, /Say how much of each report your readers covered/, "the new routing of the agent that combines");
  assert.match(combined.prompt, /What Report Reader handed back:\nHypotheses with pages; checked 7 of 10/);
  assert.match(combined.prompt, /What Data Checker handed back:\nThe data starts in 2019\./, "every member's hand-back is combined again");
  assert.equal(verdict.before, capture.answer);
});

test("a line named parent>child is replayed on that line, and a skill on the conversation has no handed task", async () => {
  const line = await replayCandidate(deps(finding("organization", "handoff", "research-assistant>agent-reader")).deps, organization, "art-capture");
  assert.equal(line.status, "corrected", line.reasons);
  const skill = { ...organization, id: "proposal-skill", asset_id: "skill-coverage", asset: { kind: "skill", name: "Coverage", scope: "reading", content: { instructions: "Say what you covered." } } } as unknown as ProposalItem;
  const none = await replayCandidate(deps(finding("skill-coverage", "synthesis", "research-assistant")).deps, skill, "art-capture");
  assert.equal(none.status, "not_replayed");
  assert.match(none.reasons, /^The cause is in the conversation's own answer, which runs again only when its turn was the conversation's first message/);
});

test("the conversation's own first turn runs again with a candidate Playbook in place", async () => {
  const playbook = { ...organization, id: "proposal-playbook", asset_id: "playbook-research-assistant", candidate_version: "pb-2", asset: { kind: "playbook", name: "Research Assistant", scope: "Working instructions of Research Assistant", content: { instructions: "Say how much of each report your readers covered." } } } as unknown as ProposalItem;
  const first = { ...capture, input_count: 1, input: "Read the report and check its claims.", units: [] };
  const { deps: replay } = deps(finding("playbook-research-assistant", "synthesis", "research-assistant"));
  const runs: { task: string; candidate?: string }[] = [];
  const verdict = await replayCandidate(
    {
      ...replay,
      engine: { ...replay.engine, experience: async () => ({ transcript: first }) } as unknown as EngineClient,
      sandbox: async (_config, task, candidate) => (runs.push({ task: said(task), candidate: candidate?.id }), { process: "Answered.", answer: candidate ? "Seven of the ten claims were checked." : "All ten claims were checked.", reads: [], limited: false }),
    },
    playbook,
    "art-capture",
  );
  assert.deepEqual(runs, [{ task: "Read the report and check its claims.", candidate: undefined }, { task: "Read the report and check its claims.", candidate: "proposal-playbook" }], "the turn's own message, once as it was and once with the candidate");
  assert.equal(verdict.status, "corrected", verdict.reasons);
  assert.match(verdict.scope, /conversation's own turn ran again/);
});

test("a correction to the conversation's first turn runs that turn again without the feedback after it; a later turn does not run alone", async () => {
  const playbook = { ...organization, id: "proposal-playbook", asset_id: "playbook-research-assistant", candidate_version: "pb-2", asset: { kind: "playbook", name: "Research Assistant", scope: "Working instructions of Research Assistant", content: { instructions: "Say how much of each report your readers covered." } } } as unknown as ProposalItem;
  // As the curator captures feedback: the original turn, then the user's correction and the redo.
  const corrected = { ...capture, input_count: 2, units: [], first: { root: "7/r1", input: "Read the report and check its claims.", execution } };
  const { deps: replay } = deps(finding("playbook-research-assistant", "synthesis", "research-assistant"));
  const runs: string[] = [];
  const run = (original: string) =>
    replayCandidate(
      {
        ...replay,
        engine: { ...replay.engine, experience: async () => ({ source: { conversation: "7", root: "7/r2", original }, transcript: corrected }) } as unknown as EngineClient,
        sandbox: async (_config, task, candidate) => (runs.push(said(task)), { process: "Answered.", answer: candidate ? "Seven of the ten claims were checked." : "All ten claims were checked.", reads: [], limited: false }),
      },
      playbook,
      "art-capture",
    );
  const verdict = await run("7/r1");
  assert.deepEqual(runs, ["Read the report and check its claims.", "Read the report and check its claims."], "the original turn's own message, once as it was and once with the candidate");
  assert.equal(verdict.status, "corrected", verdict.reasons);
  const later = await run("7/r3");
  assert.equal(later.status, "not_replayed");
  assert.match(later.reasons, /a later turn depends on everything said before it/);
});

test("a repeated member is replayed at its exact diagnosed execution rather than an arbitrary same-agent task", async () => {
  const skill = { ...organization, id: "proposal-skill", asset_id: "skill-coverage", candidate_version: "candidate-v1", asset: { kind: "skill", name: "Coverage", scope: "reading", content: { instructions: "Say what you covered." } } } as unknown as ProposalItem;
  const repeated = { ...capture, units: [{ ...capture.units[0]!, input: "First distinct source task.", _original: { process: "First exact process.", answer: "First answer.", input: "First distinct source task." } }, { ...capture.units[0]!, input: "Second distinct source task.", _original: { process: "Second exact process.", answer: "Second answer.", input: "Second distinct source task." } }] };
  const { deps: replay } = deps(finding("skill-coverage", "member_execution", "agent-reader"), [{ stage: "member_execution", node: "agent-reader", given: "right", made: "wrong", ref: "art-capture:/transcript/units/1/_original/process" }]);
  const tasks: string[] = [];
  const engine = { ...replay.engine, experience: async () => ({ transcript: repeated }) } as unknown as EngineClient;
  assert.equal(await replayable(engine, "art-capture", "agent-reader", skill.id), true, "the public precheck uses the same candidate-bound causal locus");
  const verdict = await replayCandidate({ ...replay, engine,
    sandbox: async (_config, task, candidate) => { tasks.push(said(task)); return { process: "Controlled matching assembly and exact read.", answer: candidate || said(task).includes("7 of 10") ? "7 of 10, three unknown" : "All ten checked", reads: candidate ? ["skill-coverage@candidate-v1"] : [], limited: false }; },
  }, skill, "art-capture");
  assert.equal(verdict.status, "undetermined", "the unchanged sibling already carries the coverage qualification, so selecting a task does not establish a causal improvement");
  assert.deepEqual(tasks.slice(0, 2), ["Second distinct source task.", "Second distinct source task."]);
  assert.equal(tasks.length, 4, "the exact member pair and its downstream synthesis pair both run");
});

test("ambiguous or invalid execution references never guess a source task", async () => {
  const skill = { ...organization, id: "proposal-skill", asset_id: "skill-coverage", candidate_version: "candidate-v1", asset: { kind: "skill", name: "Coverage", scope: "reading", content: { instructions: "Say what you covered." } } } as unknown as ProposalItem;
  const repeated = { ...capture, units: [{ ...capture.units[0]!, input: "First task." }, { ...capture.units[0]!, input: "Second task." }] };
  const walk = (ref: string) => ({ stage: "member_execution", node: "agent-reader", given: "right", made: "wrong", ref });
  for (const refs of [["art-capture:/transcript/units/7/process"], ["art-capture:/transcript/units/0/process", "art-capture:/transcript/units/1/process"], ["art-foreign:/transcript/units/1/process"], ["art-capture:/transcript/units/1/~2invalid"]]) {
    const { deps: replay } = deps(finding("skill-coverage", "member_execution", "agent-reader"), refs.map(walk));
    let runs = 0;
    const verdict = await replayCandidate({ ...replay, engine: { ...replay.engine, experience: async () => ({ transcript: repeated }) } as unknown as EngineClient,
      sandbox: async () => { runs++; return { process: "Unused.", answer: "Unused.", reads: [], limited: false }; },
    }, skill, "art-capture");
    assert.equal(verdict.status, "not_replayed");
    assert.equal(runs, 0);
  }
});

test("a skill uses the captured assembly, proves its exact read, and checks downstream delivery against a matched baseline", async () => {
  const skill = { ...organization, id: "proposal-skill", asset_id: "skill-coverage", candidate_version: "candidate-v1", asset: { kind: "skill", name: "Coverage", scope: "reading", content: { instructions: "Say what you covered.", references: [{ path: "counts.txt", text: "Keep denominators." }] } } } as unknown as ProposalItem;
  const { asked, deps: replay } = deps(finding("skill-coverage", "member_execution", "agent-reader"));
  const runs: { config: ExecutionSnapshot; candidate?: string; task: string }[] = [];
  const verdict = await replayCandidate({ ...replay, sandbox: async (config, task, candidate) => {
    runs.push({ config, candidate: candidate?.id, task: said(task) });
    const changed = Boolean(candidate) || said(task).includes("7 of 10, three unknown");
    return { process: "Read the exact package and its reference.", answer: changed ? "7 of 10, three unknown" : "All ten checked", reads: candidate ? ["skill-coverage@candidate-v1"] : [], limited: false };
  } }, skill, "art-capture");
  assert.equal(verdict.status, "corrected");
  assert.equal(runs.length, 4, "member and parent each run with baseline and candidate results");
  assert.ok(runs.every((run) => run.config.model.modelId === "original-model" && run.config.thinking === "high"));
  assert.deepEqual(runs.map((run) => run.candidate), [undefined, "proposal-skill", undefined, undefined]);
  assert.match(verdict.scope, /1 downstream synthesis/);
  assert.match(asked.at(-1)!.prompt, /7 of 10, three unknown/);
  const unread = await replayCandidate({ ...replay, sandbox: async () => ({ process: "", answer: "Nice answer", reads: [], limited: false }) }, skill, "art-capture");
  assert.equal(unread.status, "not_replayed");
  assert.match(unread.reasons, /was not read or run/);
});

test("feedback on an earlier request replays its downstream synthesis from the work as it stood then, not the feedback and the redo (finding 165)", async () => {
  const skill = { ...organization, id: "proposal-skill", asset_id: "skill-coverage", candidate_version: "candidate-v1", asset: { kind: "skill", name: "Coverage", scope: "reading", content: { instructions: "Say what you covered." } } } as unknown as ProposalItem;
  const { deps: replay } = deps(finding("skill-coverage", "member_execution", "agent-reader"));
  const [reader, checker] = capture.units;
  // The reader was sent back after it answered; the redo made the conversation's process long enough to be shortened.
  const later = {
    ...capture,
    process: "…[earlier part omitted from this capture]…\nUSER: You left out claims 8 to 10, redo it.\nTOOL CALL work_send u1",
    units: [{ ...reader, unit: "u1", input_count: 2, input: undefined, first: { input: "Read the report and check its claims.", settled: true } }, { ...checker, unit: "u2" }],
    original_work: { process: "USER: Read the report and check its claims.\nTOOL CALL work_start Report Reader", execution, units: [{ unit: "u1", agent: reader!.agent, returned: "Checked 7 of 10 claims." }, { unit: "u2", agent: checker!.agent, returned: "The data starts in 2019." }] },
  };
  const tasks: string[] = [];
  const verdict = await replayCandidate({ ...replay, engine: { ...replay.engine, experience: async () => ({ transcript: later }) } as unknown as EngineClient, sandbox: async (_config, task, candidate) => {
    tasks.push(said(task));
    return { process: "Read.", answer: candidate || said(task).includes("7 of 10, three unknown") ? "7 of 10, three unknown" : "All ten checked", reads: candidate ? ["skill-coverage@candidate-v1"] : [], limited: false };
  } }, skill, "art-capture");
  assert.notEqual(verdict.status, "not_replayed", verdict.reasons);
  assert.equal(tasks[0], "Read the report and check its claims.", "the reader runs its first input again");
  const synthesis = tasks.filter((task) => task.startsWith("Complete the final synthesis"));
  assert.equal(synthesis.length, 2);
  assert.ok(synthesis.every((task) => task.includes("The earlier work:\nUSER: Read the report and check its claims.") && !task.includes("redo it")), "the work as it stood when the original ended");
  assert.ok(synthesis.every((task) => task.includes("What Data Checker handed back:\nThe data starts in 2019.")));
  const without = await replayCandidate({ ...replay, engine: { ...replay.engine, experience: async () => ({ transcript: { ...later, original_work: undefined } }) } as unknown as EngineClient, sandbox: async () => ({ process: "", answer: "x", reads: ["skill-coverage@candidate-v1"], limited: false }) }, skill, "art-capture");
  assert.match(without.reasons, /captured downstream work is incomplete/, "without it, the shortened process is refused as before");
});

test("a changed reporting structure is not certified by a text rewrite", async () => {
  const moved = structuredClone(organization);
  (moved.asset.content.nodes as Record<string, { parent: string | null }>)["agent-reader"]!.parent = "agent-checker";
  const verdict = await replayCandidate(deps(finding("organization", "synthesis", "research-assistant")).deps, moved, "art-capture");
  assert.equal(verdict.status, "not_replayed");
  assert.match(verdict.reasons, /execution path/);
});

test("giving a skill to the agent that lacked it replays that agent's task with the skill in its assembly", async () => {
  const before = { "research-assistant": { parent: null, routing: "", handoff: null, mounts: [] }, "agent-reader": { parent: "research-assistant", routing: "", handoff: null, mounts: ["skill-existing"] }, "agent-checker": { parent: "research-assistant", routing: "", handoff: null, mounts: [] } };
  const given = structuredClone(before);
  given["agent-reader"].mounts.push("skill-costs");
  const scope = { ...organization, id: "proposal-scope", parent_version: "org-v1", parent: { kind: "organization", name: "Organization", content: { nodes: before } }, asset: { ...organization.asset, content: { nodes: given } } } as unknown as ProposalItem;
  const atReader = { ...finding("organization", "dispatch", "research-assistant>agent-reader"), asset_ids: ["organization", "skill-costs"], usage: "not_present" };
  const { deps: replay } = deps(atReader);
  const engine = {
    ...replay.engine,
    trial: async (ids: string[]) => ids.length ? "trial-candidate" : "trial-base",
    organizationNode: async (_node: string, preview: string) => ({ mounts: preview === "trial-candidate" ? [{ id: "skill-costs", ref: "skill-costs@v3" }] : [] }),
  } as unknown as EngineClient;
  const runs: ExecutionSnapshot[] = [];
  const verdict = await replayCandidate({ ...replay, engine, sandbox: async (config, task) => {
    runs.push(config);
    const withCosts = Boolean(config.binding.mounts?.includes("skill-costs@v3")) || said(task).includes("after costs");
    return { process: "Priced the trades.", answer: withCosts ? "Net of stamp duty and commission: after costs 4.1%" : "Gross 5.0%", reads: withCosts ? ["skill-costs@v3"] : [], limited: false };
  } }, scope, "art-capture");
  assert.equal(verdict.status, "corrected", verdict.reasons);
  assert.equal(verdict.method, "paired-assembly-v2", "a change of what an agent reads is a change of its assembly");
  assert.deepEqual(runs.slice(0, 2).map((config) => config.binding.mounts), [["skill-existing@old-version"], ["skill-existing@old-version", "skill-costs@v3"]], "the captured exact mounts, then the same with the skill given");
  const unread = await replayCandidate({ ...replay, engine, sandbox: async () => ({ process: "", answer: "Gross 5.0%", reads: [], limited: false }) }, scope, "art-capture");
  assert.match(unread.reasons, /was not read or run/, "available but unread is no evidence");

  const mixed = structuredClone(scope);
  (mixed.asset.content.nodes as Record<string, { routing: string }>)["research-assistant"]!.routing = "Hand the cost rules along with pricing work.";
  const both = await replayCandidate({ ...replay, engine }, mixed, "art-capture");
  assert.equal(both.status, "not_replayed");
  assert.match(both.reasons, /one kind of change at a time/);
});

test("a package access change replays the original member turn with the engine-expanded skill at its frozen version", async () => {
  const before = { "research-assistant": { parent: null, mounts: [] }, "agent-reader": { parent: "research-assistant", mounts: ["skill-existing"] } };
  const after = structuredClone(before); after["agent-reader"].mounts.push("plugin-costs");
  const proposal = { ...organization, parent_version: "org-before", parent: { kind: "organization", content: { nodes: before } }, asset: { ...organization.asset, content: { nodes: after } } } as unknown as ProposalItem;
  const diagnosis = { ...finding("organization", "dispatch", "research-assistant>agent-reader"), asset_ids: ["organization", "plugin-costs", "skill-costs"], content: "access" };
  const { deps: replay, asked } = deps(diagnosis);
  const direct = { ...capture.units[0], units: [], input_count: 1, input: "Price the original trades after costs." };
  const engine = {
    ...replay.engine,
    experience: async () => ({ transcript: direct }),
    proposalEvidence: async () => [{ kind: "diagnosis", content: JSON.stringify({ findings: [diagnosis], asset_versions: [{ id: "plugin-costs", version: "pkg-v2" }, { id: "skill-costs", version: "v3" }] }) }],
    trial: async (proposals: string[], versions: Record<string, string>, baseline?: string) => {
      if (!proposals.length) {
        assert.deepEqual(versions, { organization: "org-before", "plugin-costs": "pkg-v2", "skill-costs": "v3", "skill-existing": "old-version" });
        return "trial-base";
      }
      assert.deepEqual([proposals, versions, baseline], [[proposal.id], {}, "trial-base"]);
      return "trial-candidate";
    },
    organizationNode: async (node: string, preview: string) => {
      assert.equal(node, "agent-reader");
      const mounts = [{ id: "skill-existing", ref: "skill-existing@old-version", sources: ["direct"] }];
      if (preview === "trial-candidate") mounts.push({ id: "skill-costs", ref: "skill-costs@v3", sources: ["plugin:plugin-costs"] });
      return { mounts };
    },
  } as unknown as EngineClient;
  const runs: { task: string; mounts: string[] | undefined; preview?: string }[] = [];
  const verdict = await replayCandidate({ ...replay, engine, sandbox: async (config, task) => {
    runs.push({ task: said(task), mounts: config.binding.mounts, preview: config.binding.preview });
    const changed = config.binding.mounts?.includes("skill-costs@v3");
    return { process: changed ? "TOOL RESULT: read and ran skill-costs@v3." : "TOOL RESULT: no mounted cost procedure.", answer: changed ? "Net of stamp duty: 4.1%" : "Gross 5.0%", reads: changed ? ["skill-costs@v3"] : [], limited: false };
  } }, proposal, "art-direct");
  assert.equal(verdict.status, "corrected", verdict.reasons);
  assert.equal(runs.length, 2, "only the captured member's turn runs; no parent synthesis is invented");
  assert.deepEqual(runs.map((run) => run.task), [direct.input, direct.input]);
  assert.deepEqual(runs.map((run) => run.mounts), [["skill-existing@old-version"], ["skill-existing@old-version", "skill-costs@v3"]]);
  assert.deepEqual(runs.map((run) => run.preview), ["trial-base", "trial-candidate"]);
  assert.match(verdict.scope, /conversation's own turn/);
  assert.equal(asked.length, 2);
  assert.match(asked[0]!.prompt, /Execution record 1:\nTOOL RESULT: no mounted cost procedure/);
  assert.match(asked[0]!.prompt, /Execution record 2:\nTOOL RESULT: read and ran skill-costs@v3/);
  assert.match(asked[1]!.prompt, /Execution record 1:\nTOOL RESULT: read and ran skill-costs@v3/);
  assert.match(asked[1]!.prompt, /Execution record 2:\nTOOL RESULT: no mounted cost procedure/);
});

test("a corrected step reruns with its original assets, and the reruns tell stable, intermittent and chance apart", async () => {
  const first = { ...capture, input_count: 1, input: "Read the report and check its claims.", units: [] };
  const answers = ["All ten claims were checked.", "Seven of the ten claims were checked.", "All ten claims were checked."];
  const { deps: replay } = deps(finding("playbook-research-assistant", "synthesis", "research-assistant"));
  const models = {
    getModel: () => ({}),
    completeSimple: async (_model: unknown, context: { messages: { content: string }[] }) => ({ content: [{ type: "toolCall", name: "record_shortfall", arguments: { has: context.messages[0]!.content.includes("All ten claims") ? "yes" : "no" } }] }),
  } as unknown as Models;
  const tasks: string[] = [];
  const done = await rerunOriginal(
    { ...replay, models, engine: { ...replay.engine, experience: async () => ({ transcript: first }) } as unknown as EngineClient, sandbox: async (_config, task) => (tasks.push(said(task)), { process: "Answered.", answer: answers[tasks.length - 1]!, reads: [], limited: false }) },
    "art-capture",
    "research-assistant",
    "Says all claims were checked when only some were.",
  );
  assert.ok(!("reason" in done), JSON.stringify(done));
  assert.deepEqual(done.runs.map((run) => run.has), ["yes", "no", "yes"]);
  assert.equal(tasks.length, 3, "three runs of the same message, nothing else");
  assert.deepEqual(noiseReading(done.runs), { reading: "intermittent", still: 2, judged: 3 });
  assert.equal(noiseReading([{ has: "yes" }, { has: "yes" }, { has: "unclear" }]).reading, "stable");
  assert.equal(noiseReading([{ has: "no" }, { has: "no" }, { has: "no" }]).reading, "chance");
  assert.equal(noiseReading([{ has: "yes" }, { has: "unclear" }, { has: "unclear" }]).reading, "unclear", "one judged run says nothing about chance");
  const member = await rerunOriginal({ ...replay, models }, "art-capture", "agent-checker", "x");
  assert.ok("reason" in member && /the complete input of the work handed over/.test(member.reason), "a step that cannot be isolated is not rerun");
});

test("a probe runs the step as it was and with the trial content, for the diagnosis to read", async () => {
  const first = { ...capture, input_count: 1, input: "Read the report and check its claims.", units: [] };
  const { deps: replay } = deps(finding("playbook-research-assistant", "synthesis", "research-assistant"));
  const trials: (string | undefined)[] = [];
  const probed = await probeStep(
    { ...replay, engine: { ...replay.engine, experience: async () => ({ transcript: first }) } as unknown as EngineClient, sandbox: async (_config, _task, _candidate, trial) => (trials.push(trial), { process: "Answered.", answer: trial ? "Seven of the ten claims were checked." : "All ten claims were checked.", reads: [], limited: false }) },
    "art-capture",
    "research-assistant",
    { kind: "playbook", content: "Say how many of the claims you checked, out of how many." },
  );
  assert.ok(!("reason" in probed), JSON.stringify(probed));
  assert.equal(probed.before, "All ten claims were checked.");
  assert.equal(probed.after, "Seven of the ten claims were checked.");
  assert.deepEqual(trials.map((trial) => trial?.startsWith("[Your Playbook, for this run only, adds:") ?? false).sort(), [false, true], "one run as it was, one with the trial content");
});

test("a probe that ran is kept as the study's evidence, and one that could not be kept is read but not cited", async () => {
  // Platform design §184: a finding may cite the kept probe, and quote it to refute a hypothesis.
  const first = { ...capture, input_count: 1, input: "Read the report and check its claims.", units: [] };
  const { deps: replay } = deps(finding("playbook-research-assistant", "synthesis", "research-assistant"));
  const ran: Parameters<typeof probeStep>[0] = { ...replay, engine: { ...replay.engine, experience: async () => ({ transcript: first }) } as unknown as EngineClient, sandbox: async (_config, _task, _candidate, trial) => ({ process: "Answered.", answer: trial ? "Seven of the ten claims were checked." : "All ten claims were checked.", reads: [], limited: false }) };
  const kept: object[] = [];
  let keeping = true;
  const engine = { brief: async () => ({ request: { kind: "learning", feedback_refs: ["art-capture"] } }), keepProbe: async (body: object) => { if (!keeping) throw new Error("engine away"); kept.push(body); return "art-probe-1"; } } as unknown as EngineClient;
  const [tool] = probeExtension(engine, () => ran, async () => undefined).tools!;
  const run = (studyId: string) =>
    (tool as unknown as { execute: (args: object, api: object, context: object) => Promise<{ output: { text: string }[]; details: { probed: boolean; evidence_ref?: string } }> }).execute(
      { feedback_ref: "art-capture", node: "research-assistant", kind: "playbook", content: "Say how many of the claims you checked, out of how many." },
      { conversationId: "conversation-1", snapshot: async () => ({ kind: "study", studyId }) },
      {},
    );
  const probed = await run("study-1");
  assert.deepEqual(probed.details, { probed: true, evidence_ref: "art-probe-1" });
  assert.equal(JSON.parse(probed.output[0]!.text).evidence_ref, "art-probe-1");
  assert.deepEqual(kept, [{ study: "study-1", capture: "art-capture", node: "research-assistant", trial: { kind: "playbook", content: "Say how many of the claims you checked, out of how many." }, scope: JSON.parse(probed.output[0]!.text).scope, before: "All ten claims were checked.", after: "Seven of the ten claims were checked." }]);
  keeping = false;
  const unkept = await run("study-2");
  assert.deepEqual(unkept.details, { probed: true }, "the probe ran; only its keeping failed");
  assert.match(JSON.parse(unkept.output[0]!.text).kept, /do not cite it/);
});

test("only a learning study probes, only the work it was given, and at most twice", async () => {
  const { deps: replay } = deps(finding("playbook-research-assistant", "synthesis", "research-assistant"));
  const brief = { request: { kind: "learning", feedback_refs: ["art-capture"] } };
  const engine = { brief: async () => brief } as unknown as EngineClient;
  const [tool] = probeExtension(engine, () => replay, async () => undefined).tools!;
  const run = (binding: object | undefined, ref = "art-capture") =>
    (tool as unknown as { execute: (args: object, api: object, context: object) => Promise<{ details: { probed: boolean } }> }).execute(
      { feedback_ref: ref, node: "agent-checker", kind: "playbook", content: "Say which years the data covers." },
      { conversationId: "conversation-1", snapshot: async () => binding },
      {},
    );
  await assert.rejects(run({ kind: "workspace" }), /Only a learning study probes/);
  await assert.rejects(run({ kind: "study", studyId: "study-1" }, "art-elsewhere"), /feedback references/);
  for (let i = 0; i < PROBES; i++) assert.equal((await run({ kind: "study", studyId: "study-1" })).details.probed, false, "a step that cannot be isolated is reported, not run");
  await assert.rejects(run({ kind: "study", studyId: "study-1" }), /has run its 2 probes/);
  assert.equal((await run({ kind: "study", studyId: "study-2" })).details.probed, false, "the limit is per study");
  brief.request.kind = "research";
  await assert.rejects(run({ kind: "study", studyId: "study-3" }), /Only a learning study probes/);
});

test("work given to another member is replayed by that member on the recorded brief, and combined under the new version", async () => {
  const rerouted = {
    ...organization,
    id: "proposal-reroute",
    parent: { content: { nodes: { "research-assistant": { parent: null }, "agent-reader": { parent: "research-assistant" }, "agent-checker": { parent: "research-assistant" } } } },
    notes: { effect: "Claim checks go to Claim Pricer.", reroute: { from: "agent-reader", to: "agent-pricer" } },
    asset: { ...organization.asset, content: { nodes: { "research-assistant": { parent: null, routing: "Hand claim checks to Claim Pricer.", handoff: null }, "agent-reader": { parent: null, routing: "", handoff: null }, "agent-checker": { parent: "research-assistant", routing: "", handoff: null }, "agent-pricer": { parent: "research-assistant", routing: "", handoff: { brief: "The claims.", returns: "How many claims you checked out of how many." } } } } },
  } as unknown as ProposalItem;
  const { deps: replay } = deps(finding("organization", "dispatch", "research-assistant>agent-reader"));
  const taker = { ...execution, model: { provider: "faux", modelId: "taker" }, binding: { kind: "workspace" as const, node: "agent-pricer", mounts: [] } };
  const assembled: { agent: string; returns?: string }[] = [];
  const runs: { model: string; routing?: string; task: string }[] = [];
  const sandbox = async (config: ExecutionSnapshot, task: string) => {
    runs.push({ model: config.model.modelId, ...(config.binding.routing ? { routing: config.binding.routing } : {}), task: task.slice(0, 40) });
    const better = config.model.modelId === "taker" || task.includes("Seven of the ten");
    return { process: "Answered.", answer: better ? "Seven of the ten claims were checked." : "All ten claims were checked.", reads: [], limited: false };
  };
  const verdict = await replayCandidate({ ...replay, sandbox, assemble: async (agent, handoff) => (assembled.push({ agent, ...(handoff?.returns ? { returns: handoff.returns } : {}) }), taker) }, rerouted, "art-capture");
  assert.equal(verdict.status, "corrected", verdict.reasons);
  assert.deepEqual(assembled, [{ agent: "agent-pricer", returns: "How many claims you checked out of how many." }], "the member that takes the work, under its line's handoff");
  assert.deepEqual(runs.slice(0, 2).map((run) => run.model), ["original-model", "taker"], "the original member's run beside the new member's, on the same brief");
  assert.equal(runs[0]!.task, runs[1]!.task);
  assert.deepEqual(runs.slice(2).map((run) => run.routing ?? null), [null, "Hand claim checks to Claim Pricer."], "the agent above combines the new result under the new routing");
  assert.match(verdict.scope, /^agent-pricer ran the brief Report Reader was handed/);
  const nobody = await replayCandidate({ ...replay, sandbox, assemble: async () => taker }, { ...rerouted, notes: { effect: "x", reroute: { from: "agent-ghost", to: "agent-pricer" } } } as unknown as ProposalItem, "art-capture");
  assert.equal(nobody.status, "not_replayed");
  assert.match(nobody.reasons, /agent-ghost did no work in this capture/);
  const unassembled = await replayCandidate({ ...replay, sandbox }, rerouted, "art-capture");
  assert.match(unassembled.reasons, /could not be assembled/);
});

test("a shared entry is replayed on each member that needed it, and holds only when none did worse", async () => {
  const entry = { ...organization, id: "proposal-entry", asset_id: "memory-tables", candidate_version: "kt-2", parent: null, asset: { kind: "memory_entry", name: "Tables are at the end", scope: "Broker reports", content: { text: "Broker reports put their tables at the end.", type: "fact", reader: { scope: "organization", owner: "" } } } } as unknown as ProposalItem;
  const { deps: replay } = deps(finding("memory-tables", "dispatch", "research-assistant>agent-reader"));
  const both = [finding("memory-tables", "dispatch", "research-assistant>agent-reader"), finding("memory-tables", "dispatch", "research-assistant>agent-checker")];
  const engine = { ...replay.engine, proposalEvidence: async () => [{ ref: "art-d", kind: "diagnosis", content: JSON.stringify({ findings: both }), shortened: false }] } as unknown as EngineClient;
  const verdict = await replayCandidate(
    { ...replay, engine, sandbox: async (_config, task, candidate) => ({ process: "Read.", answer: candidate || said(task).includes("Seven of the ten") ? "Seven of the ten claims were checked." : "All ten claims were checked.", reads: candidate ? ["memory-tables@kt-2"] : [], limited: false }) },
    entry,
    "art-capture",
  );
  assert.equal(verdict.status, "corrected", verdict.reasons);
  assert.match(verdict.scope, /^1 member that needed the entry ran again with it in their recall: research-assistant>agent-reader\./, "the checker's work cannot be isolated, so the reader's alone ran");
});

test("a joint pair runs together: the member's change under its line's new handoff, combined under the new version", async () => {
  const playbook = { ...organization, id: "proposal-member", asset_id: "playbook-agent-reader", candidate_version: "pb-2", joint: { id: "pair:proposal-member", kind: "pair", members: ["proposal-org"] }, asset: { kind: "playbook", name: "Report Reader", scope: "Working instructions of Report Reader", content: { instructions: "Hand back how many claims you checked out of how many." } } } as unknown as ProposalItem;
  const { deps: replay } = deps(finding("playbook-agent-reader", "member_execution", "research-assistant>agent-reader"));
  const runs: { instructions: string; candidate?: string; routing?: string }[] = [];
  const verdict = await replayJoint(
    {
      ...replay,
      sandbox: async (config, task, candidate) => (
        runs.push({ instructions: config.instructions, ...(candidate ? { candidate: candidate.id } : {}), ...(config.binding.routing ? { routing: config.binding.routing } : {}) }),
        { process: "Done.", answer: candidate || said(task).includes("Seven of the ten") ? "Seven of the ten claims were checked." : "All ten claims were checked.", reads: [], limited: false }
      ),
    },
    playbook,
    organization,
    "art-capture",
  );
  assert.equal(verdict.status, "corrected", verdict.reasons);
  assert.equal(runs[1]!.candidate, "proposal-member");
  assert.match(runs[1]!.instructions, /What your final answer hands back, as the organization asks of this line: The hypotheses with pages, and how many claims you checked out of how many\.$/, "the member runs under the pair's new handoff");
  assert.ok(!runs[0]!.instructions.includes("how many claims you checked"), "its baseline under the old one");
  assert.equal(runs.at(-1)!.routing, "Say how much of each report your readers covered.", "the agent above combines under the pair's routing");
  assert.match(verdict.scope, /^Both changes ran together/);
  const card = { ...organization, id: "proposal-card", asset: { kind: "usercard", name: "UserCard", content: { lines: [] } } } as unknown as ProposalItem;
  assert.equal((await replayJoint(replay, playbook, card, "art-capture")).status, "not_replayed");
});

test("a research member's study runs again from its study, as a replay, for the original and the candidate", async () => {
  // Platform design §43: the member was a study; a review it wrote later does not stop its study being run again.
  const study: ExecutionSnapshot = { ...execution, extensions: ["study", "engine-research", "skills"], binding: { kind: "study", node: "research-assistant", studyId: "study-member-1", studyKind: "research", mounts: ["skill-existing@old-version"], toolsOff: [] } };
  const member = { execution: study, node: "research-assistant", mode: "research", input_count: 2, study_input: "Work: Momentum reading\n\nYour brief: test 12-1 momentum.", brief: { objective: "Test 12-1 momentum." }, process: "Ran three backtests.", returned: "12-1 momentum leads before costs.", answer: "12-1 momentum leads before costs." };
  const skill = { ...organization, id: "proposal-skill", asset_id: "skill-costs", candidate_version: "candidate-v1", asset: { kind: "skill", name: "Costs", scope: "studies", content: { instructions: "Report results net of costs." } } } as unknown as ProposalItem;
  const { deps: base } = deps(finding("skill-costs", "member_execution", "research-assistant>research-assistant"));
  const runs: { config: ExecutionSnapshot; task: string; candidate?: string }[] = [];
  const replay = {
    ...base,
    engine: { ...base.engine, experience: async () => ({ transcript: { ...capture, units: [member] } }) } as unknown as EngineClient,
    sandbox: async (config: ExecutionSnapshot, task: string, candidate?: ProposalItem) => {
      runs.push({ config, task, candidate: candidate?.id });
      return { process: "Ran the study again.", answer: candidate ? "7 of 10, three unknown" : "12-1 momentum leads before costs.", reads: candidate ? ["skill-costs@candidate-v1"] : [], limited: false, replay: `study-replay-${runs.length}` };
    },
  };
  const verdict = await replayCandidate(replay, skill, "art-capture");
  const own = runs.filter((run) => run.config.binding.kind === "study");
  assert.equal(own.length, 2, "the study ran again for the original and for the candidate");
  assert.ok(own.every((run) => run.task === member.study_input && run.config.binding.studyId === "study-member-1"));
  assert.deepEqual(own.map((run) => run.candidate), [undefined, "proposal-skill"]);
  assert.match(verdict.scope, /each as a replay of the same request that counted no trial, read no holdout and kept nothing/);
});

test("a candidate is for the requests whose listed defects its authorizing findings explain", async () => {
  // Platform design §44.5: in a joint study each candidate is replayed on its own mechanism's work.
  const diagnosis = { findings: [
    { hypothesis: "a", owner: "asset", status: "supported", intervention: "edit", predicts: { change: "The next work of this kind does what the change asks.", not_when: "Work of another kind." }, asset_ids: ["playbook-research-assistant"], explains: ["d2"] },
    { hypothesis: "b", owner: "asset", status: "supported", intervention: "edit", predicts: { change: "The next work of this kind does what the change asks.", not_when: "Work of another kind." }, asset_ids: ["skill-pages"], explains: ["d1"] },
    { hypothesis: "c", owner: "execution", status: "unresolved", intervention: "none", asset_ids: [], explains: ["d3"] },
  ] };
  const engine = (defects: object[]) => ({
    brief: async () => ({ request: { defects } }),
    proposalEvidence: async () => [{ ref: "art-p", kind: "evidence_projection", source_kind: "diagnosis", content: JSON.stringify({ source_ref: "art-d", content: diagnosis }), shortened: false }],
  }) as unknown as EngineClient;
  const playbook = { id: "proposal-1", source: "study-joint", asset_id: "playbook-research-assistant" } as ProposalItem;
  const listedDefects = [{ id: "d1", root: "7/a" }, { id: "d2", root: "8/b" }, { id: "d3", root: "9/c" }];
  assert.deepEqual(await explainedRoots(engine(listedDefects), playbook), ["8/b"]);
  assert.equal(await explainedRoots(engine([]), playbook), undefined, "a study that listed no defects: all its work");
});

test("whether a step can run again by itself is known without running it", async () => {
  // Real A/A takes only such work (platform design §44.7): a later turn of a conversation depends on all said before.
  const engine = { experience: async () => ({ transcript: capture }) } as unknown as EngineClient;
  assert.equal(await replayable(engine, "art-capture", "agent-reader"), true, "work handed to a member");
  assert.match(String(await replayable(engine, "art-capture", "research-assistant")), /runs again only when its turn was the conversation's first message/);
  assert.match(String(await replayable({ experience: async () => { throw new Error("gone"); } } as unknown as EngineClient, "art-x", "agent-reader")), /could not be read/);
  // A unit sent back after it had answered runs its first input again; one steered while it worked does not (finding 163).
  const reader = capture.units[0]!;
  const sentBack = { experience: async () => ({ transcript: { ...capture, units: [{ ...reader, input_count: 2, input: undefined, first: { input: "Read the report and check its claims.", settled: true } }, capture.units[1]] } }) } as unknown as EngineClient;
  assert.equal(await replayable(sentBack, "art-capture", "agent-reader"), true, "sent back after it answered");
  // Its long redo shortens the process from its start, which a run from the first input does not read (finding 165).
  const cut = { experience: async () => ({ transcript: { ...capture, units: [{ ...reader, input_count: 2, input: undefined, process: "…[the opening 9000 characters of the process omitted from this capture]…\nRedid the audit.", first: { input: "Read the report and check its claims.", settled: true } }, capture.units[1]] } }) } as unknown as EngineClient;
  assert.equal(await replayable(cut, "art-capture", "agent-reader"), true, "a redo long enough to be shortened");
  const steered = { experience: async () => ({ transcript: { ...capture, units: [{ ...reader, input_count: 2, input: undefined }, capture.units[1]] } }) } as unknown as EngineClient;
  assert.match(String(await replayable(steered, "art-capture", "agent-reader")), /Input that arrived while the work was still running needs its original timing/);
});

test("a unit's first input ran to its end when the message before the next input is an answer that called nothing (finding 163)", () => {
  const brief = { role: "user", content: "Audit the data.", timestamp: 1 } as Message;
  const answered = { role: "assistant", content: [{ type: "text", text: "u1 done: 153 suspended sessions." }] } as unknown as Message;
  const calling = { role: "assistant", content: [{ type: "text", text: "Reading." }, { type: "toolCall", id: "c1", name: "data_describe", arguments: {} }] } as unknown as Message;
  const result = { role: "toolResult", toolCallId: "c1", toolName: "data_describe", content: [{ type: "text", text: "{}" }], isError: false, timestamp: 2 } as unknown as Message;
  const again = { role: "user", content: "List the dates.", timestamp: 3 } as Message;
  assert.equal(settledBefore([brief, answered, again], again), true, "sent back after it answered");
  assert.equal(settledBefore([brief, calling, result, again], again), false, "steered while it worked");
  const answer = { role: "user", content: 'Answer to your question "Which window?": 20 days', timestamp: 4 } as Message;
  assert.equal(settledBefore([brief, answered, answer], answer), false, "the answer to a question it waited on is not new work");
});

test("a run without the shortfall and one with it part ways at the first tool call that differs", () => {
  // Platform design §49.17, after RSI v5's layer 1: the first candidate for the decisive step.
  const without = ["USER: price the trades", 'TOOL CALL skill_read {"id":"method-desk-costs"}', "RESULT …", 'TOOL CALL backtest_run {"costs":"desk"}', "ANSWER"].join("\n");
  const failing = ["USER: price the trades", '  TOOL CALL skill_read {"id":"method-desk-costs"}', "RESULT …", 'TOOL CALL backtest_run {"costs":"default"}', "ANSWER"].join("\n");
  assert.equal(firstDivergence(without, failing), 'call 2: the run without the problem made TOOL CALL backtest_run {"costs":"desk"}; the run with it made TOOL CALL backtest_run {"costs":"default"}');
  assert.equal(firstDivergence(without, without), undefined, "no divergence when the calls are the same");
  assert.match(firstDivergence(without, 'TOOL CALL skill_read {"id":"method-desk-costs"}')!, /call 2: .*the run with it made no further tool call/, "one that stopped calling tools parts ways where it stopped");
});


test("an exhausted sandbox is unavailable execution, never an empty successful comparison", async () => {
  const proposal = { ...organization, id: "proposal-budget", asset_id: "playbook-agent-reader", asset: { kind: "playbook", name: "Coverage", content: { text: "Preserve the coverage denominator." } } } as unknown as ProposalItem;
  const { asked, deps: replay } = deps(finding(proposal.asset_id, "member_execution", "agent-reader"));
  let attempted = 0;
  const verdict = await replayCandidate({ ...replay, sandbox: async () => { attempted++; throw new ModelBudgetError("budget_exhausted", "Controlled request allowance reached"); } }, proposal, "art-capture");
  assert.equal(attempted, 1);
  assert.equal(verdict.status, "unavailable");
  assert.match(verdict.reasons, /budget_exhausted/);
  assert.equal(asked.length, 0, "a judge must not compare an absent budget-stopped result");
  assert.equal(verdict.before, undefined);
  assert.equal(verdict.after, undefined);
});

test("an exact captured original restores a shortened member and its downstream without changing task identity", async () => {
  const skill = { ...organization, id: "proposal-original", asset_id: "skill-coverage", candidate_version: "candidate-v1", asset: { kind: "skill", name: "Coverage", content: { instructions: "Preserve the denominator." } } } as unknown as ProposalItem;
  const { deps: replay } = deps(finding(skill.asset_id, "member_execution", "agent-reader"));
  const original = structuredClone(capture);
  const reader = original.units[0]!;
  const exactMember = reader.process + "\n" + "Observed source. ".repeat(5000) + " SOURCE_MEMBER_TAIL";
  const exactParent = original.process + "\n" + "Received work. ".repeat(5000) + " SOURCE_PARENT_TAIL";
  Object.assign(reader, { process: "…[earlier part omitted from this capture]…", _original: { process: exactMember, answer: reader.answer, input: reader.brief.objective } });
  Object.assign(original, { process: "…[earlier part omitted from this capture]…", _original: { process: exactParent, answer: original.answer } });
  const tasks: string[] = [];
  const verdict = await replayCandidate({ ...replay, engine: { ...replay.engine, experience: async () => ({ transcript: original }) } as unknown as EngineClient, sandbox: async (_config, task, candidate) => {
    tasks.push(said(task));
    return { process: "Read exact source.", answer: candidate || said(task).includes("7 of 10, three unknown") ? "7 of 10, three unknown" : "All ten checked", reads: candidate ? ["skill-coverage@candidate-v1"] : [], limited: false };
  } }, skill, "art-capture");
  assert.notEqual(verdict.status, "not_replayed", verdict.reasons);
  assert.equal(tasks.length, 4);
  assert.equal(tasks[0], reader.brief.objective);
  assert.ok(tasks[2]!.includes(exactParent));
  assert.ok(tasks[3]!.includes(exactParent));
  assert.match(verdict.scope, /1 downstream synthesis/);
});


test("an absent sandbox arm stays not_replayed and never reaches the paired judge", async () => {
  const proposal = { ...organization, id: "proposal-empty", asset_id: "playbook-agent-reader", asset: { kind: "playbook", name: "Coverage", content: { text: "Preserve the coverage denominator." } } } as unknown as ProposalItem;
  const { asked, deps: replay } = deps(finding(proposal.asset_id, "member_execution", "agent-reader"));
  let attempted = 0;
  const verdict = await replayCandidate({ ...replay, sandbox: async () => { attempted++; return undefined; } }, proposal, "art-capture");
  assert.equal(attempted, 2);
  assert.equal(verdict.status, "not_replayed");
  assert.equal(asked.length, 0, "no completed pair exists for a comparison");
  assert.equal(verdict.before, undefined); assert.equal(verdict.after, undefined);
});

test("a plugin-migrated roster agent's Playbook candidate is replayed on the work it was handed", async () => {
  const agentRun = { ...execution, instructions: "You are review-kit:reviewer, a roster agent from the review-kit plugin.\n\nRead the saved run and report what its costs leave out.", binding: { ...execution.binding, node: "agent-review-kit-reviewer" } } as ExecutionSnapshot;
  const handed = {
    ...capture,
    units: [
      { execution: agentRun, node: "agent-review-kit-reviewer", input_count: 1, input: "Review what the saved run's costs leave out.", agent: { id: "agent-review-kit-reviewer", name: "review-kit:reviewer" }, brief: { objective: "Review what the saved run's costs leave out." }, process: "Read the run summary.", returned: "Checked 7 of 10 cost lines.", answer: "All costs are recorded." },
      capture.units[1]!,
    ],
  };
  const candidate = { ...organization, id: "proposal-plugin-playbook", asset_id: "playbook-agent-review-kit-reviewer", candidate_version: "playbook-2", parent: { content: { instructions: "Read the saved run and report what its costs leave out." } }, asset: { kind: "playbook", name: "review-kit:reviewer", scope: "Reviews a saved run's costs", content: { instructions: "Read the saved run's recorded costs first, then report what they leave out." } } } as unknown as ProposalItem;
  const { deps: replay } = deps({ ...finding("playbook-agent-review-kit-reviewer", "member_execution", "agent-review-kit-reviewer"), content: "practice", layer: "member" });
  const engine = { ...replay.engine, experience: async () => ({ transcript: handed }) } as unknown as EngineClient;
  assert.equal(await replayable(engine, "art-capture", "agent-review-kit-reviewer", candidate.id), true, "found by the migrated roster agent that did it");
  const runs: { task: string; candidate?: string; node?: string }[] = [];
  const verdict = await replayCandidate({ ...replay, engine, sandbox: async (config, task, given) => {
    runs.push({ task: said(task), candidate: given?.id, node: config.binding?.node });
    return { process: "Read the run.", answer: given || said(task).includes("7 of 10") ? "7 of 10 cost lines checked; stamp duty is left out." : "All costs are recorded.", reads: [], limited: false };
  } }, candidate, "art-capture");
  assert.deepEqual(runs.slice(0, 2), [{ task: "Review what the saved run's costs leave out.", candidate: undefined, node: "agent-review-kit-reviewer" }, { task: "Review what the saved run's costs leave out.", candidate: "proposal-plugin-playbook", node: "agent-review-kit-reviewer" }], "its own task, once as it ran and once with the candidate");
  assert.equal(verdict.status, "corrected", verdict.reasons);
  assert.equal(runs.length, 4, "its step and the synthesis downstream of it, each as it ran and with the candidate");
  assert.match(verdict.scope, /^review-kit:reviewer's work and 1 downstream synthesis step/, "named as the user knows it");
});

test("the replay judge also says whether the predicted change showed, beside the verdict and never deciding it (§216)", async () => {
  const skill = { ...organization, id: "proposal-skill", asset_id: "skill-coverage", candidate_version: "candidate-v1", asset: { kind: "skill", name: "Coverage", scope: "reading", content: { instructions: "Say what you covered." } } } as unknown as ProposalItem;
  const predicts = { change: "Asked to check a report's claims, the reader says how many it checked out of how many.", not_when: "A request that asks for no check." };
  const { deps: replay } = deps({ ...finding("skill-coverage", "member_execution", "agent-reader"), content: "method", layer: "member", predicts });
  const prompts: string[] = [];
  const models = {
    ...replay.models,
    getModel: () => ({}),
    completeSimple: async (_model: unknown, context: { systemPrompt: string; messages: { content: string }[]; tools?: { name: string; parameters: { properties?: Record<string, unknown> } }[] }) => {
      const prompt = context.messages[0]!.content;
      if (context.tools?.some((tool) => tool.name === "record_replay")) {
        prompts.push(prompt);
        assert.ok(context.tools[0]!.parameters.properties?.shows_first, "asked only when there is a prediction");
        const candidateFirst = /7 of 10/.test(prompt.split("Answer 2:")[0]!.split("Answer 1:")[1] ?? "");
        return { content: [{ type: "toolCall", name: "record_replay", arguments: { first: candidateFirst ? "no" : "yes", second: candidateFirst ? "yes" : "no", worse: "neither", reasons: "The replayed answer states its coverage.", shows_first: candidateFirst ? "yes" : "no", shows_second: candidateFirst ? "no" : "yes" } }] };
      }
      return replay.models.completeSimple(_model as never, context as never);
    },
  } as unknown as Models;
  const verdict = await replayCandidate({ ...replay, models, sandbox: async (_config, task, candidate) => ({ process: "Read.", answer: candidate || said(task).includes("7 of 10") ? "Checked 7 of 10 claims." : "All ten checked.", reads: candidate ? ["skill-coverage@candidate-v1"] : [], limited: false }) }, skill, "art-capture");
  assert.equal(verdict.status, "corrected", verdict.reasons);
  assert.equal(verdict.predicted, "yes", "both readings saw the candidate show it");
  assert.ok(prompts.every((prompt) => prompt.includes(predicts.change) && prompt.includes("does not decide it")));
});

/** A conversation's entries as a capture keeps them: a turn that handed work out, waited, and combined the report. */
const turn = (conversation: string, start: number, opener = "raqs.user") => [
  { entry: start, conversation, kind: opener },
  { entry: start + 1, conversation, kind: "pi.system" },
  { entry: start + 2, conversation, kind: "pi.assistant" },
  { entry: start + 3, conversation, kind: "pi.tool-result" },
  { entry: start + 4, conversation, kind: "pi.assistant" },
  { entry: start + 10, conversation, kind: "raqs.work-result" },
  { entry: start + 11, conversation, kind: "raqs.work-report" },
  { entry: start + 12, conversation, kind: "pi.assistant" },
];

test("an answer combined from members' reports runs again from where the last report arrived, for a cause in combining them (§217)", async () => {
  const playbook = { ...organization, id: "proposal-playbook", asset_id: "playbook-research-assistant", candidate_version: "pb-2", asset: { kind: "playbook", name: "Research Assistant", scope: "Working instructions of Research Assistant", content: { instructions: "Say how much of each report your readers covered." } } } as unknown as ProposalItem;
  // An earlier turn that also combined a report: the request's own turn is from its last message of the user.
  const combined = { ...capture, input_count: 3, _original: { process: capture.process, answer: capture.answer, conversation: "7", boundaries: [...turn("7", 1).slice(0, 7), { entry: 14, conversation: "7", kind: "pi.assistant" }, ...turn("7", 30)] } };
  const run = async (stage: string) => {
    const { asked, deps: replay } = deps(finding("playbook-research-assistant", stage, "research-assistant"));
    const runs: { context?: { conversation: string; at: number }; task: string; candidate?: string }[] = [];
    const engine = { ...replay.engine, experience: async () => ({ source: { conversation: "7", root: "7/r2" }, transcript: combined }) } as unknown as EngineClient;
    const verdict = await replayCandidate({
      ...replay,
      engine,
      sandbox: async (config, task, candidate) => (runs.push({ ...(config.context ? { context: config.context } : {}), task: said(task), candidate: candidate?.id }), { process: "Read the report.", answer: candidate ? "Seven of the ten claims were checked." : "All ten claims were checked.", reads: [], limited: false, asked: "Read the report and check its claims." }),
    }, playbook, "art-capture");
    return { verdict, runs, asked, engine };
  };
  const { verdict, runs, asked, engine } = await run("synthesis");
  assert.deepEqual(runs, [
    { context: { conversation: "7", at: 40 }, task: "again 41", candidate: undefined },
    { context: { conversation: "7", at: 40 }, task: "again 41", candidate: "proposal-playbook" },
  ], "forked at the entry before the turn's last report, which each arm receives again; an earlier turn's report is not it");
  assert.equal(verdict.status, "corrected", verdict.reasons);
  assert.match(verdict.scope, /^The conversation's own answer after its members' reports ran again/);
  assert.match(verdict.scope, /It ran from where the last report arrived; all before stayed as recorded .*a history it did not produce\. This is its direct effect on combining what came back/, "the card says what it holds fixed");
  assert.ok(asked.filter((item) => item.prompt.includes("The task both answers answer:\nRead the report and check its claims.")).length === 2, "the judge reads what the user asked, as the fork found it");
  assert.equal(await replayable(engine, "art-capture", "research-assistant"), true, "such a step runs again by itself");

  const earlier = await run("dispatch");
  assert.equal(earlier.verdict.status, "not_replayed");
  assert.deepEqual(earlier.runs, [], "nothing runs for a cause before the reports came back");
  assert.match(earlier.verdict.reasons, /^Its cause is placed at the dispatch step, not in combining what came back\. A replay runs again only from where the members' reports arrived/);
});

test("a member that handed work on combines its report again in its own conversation, then the agents above combine as before (§217)", async () => {
  const playbook = { ...organization, id: "proposal-reader", asset_id: "playbook-agent-reader", candidate_version: "pb-2", asset: { kind: "playbook", name: "Report Reader", scope: "Working instructions of Report Reader", content: { instructions: "Say how many claims your checkers covered." } } } as unknown as ProposalItem;
  // Its earlier answer, a note that it waits, made the report look like a send-back to captures before §217.
  const reader = { ...capture.units[0]!, input_count: 2, first: { input: "Read the report and check its claims.", settled: true }, _original: { process: "Handed the claims to a checker; waited.", answer: capture.units[0]!.answer, conversation: "9", boundaries: turn("9", 50, "pi.user") } };
  const { deps: replay } = deps(finding("playbook-agent-reader", "synthesis", "agent-reader"));
  const runs: { context?: { conversation: string; at: number }; task: string; candidate?: string }[] = [];
  const verdict = await replayCandidate({
    ...replay,
    engine: { ...replay.engine, experience: async () => ({ transcript: { ...capture, units: [reader, capture.units[1]!] } }) } as unknown as EngineClient,
    sandbox: async (config, task, candidate) => (runs.push({ ...(config.context ? { context: config.context } : {}), task: said(task).slice(0, 40), candidate: candidate?.id }), { process: "Done.", answer: candidate || said(task).includes("7 of 10") ? "Checked 7 of 10 claims." : "All ten checked.", reads: [], limited: false, asked: "Read the report and check its claims." }),
  }, playbook, "art-capture");
  assert.deepEqual(runs.slice(0, 2), [
    { context: { conversation: "9", at: 60 }, task: "again 61", candidate: undefined },
    { context: { conversation: "9", at: 60 }, task: "again 61", candidate: "proposal-reader" },
  ], "the member's answer after its report, not its first input run alone");
  assert.ok(runs.slice(2).every((item) => !item.context && item.task.startsWith("Complete the final synthesis")), "the conversation above combines the member's two answers");
  assert.equal(verdict.status, "corrected", verdict.reasons);
  assert.match(verdict.scope, /^Report Reader's answer after its members' reports and 1 downstream synthesis step\(s\) ran/);
  // Kept by the engine at most 600 characters, with a long agent name and a joint pair's prefix too.
  assert.ok(`Both changes ran together: ${verdict.scope.replace("Report Reader", "cost-review:cost-reviewer-of-trading-costs")}`.length <= 600, verdict.scope);
});

test("work that went well is also read for whether it has the situation the change is for, apart from the blind comparison (§217)", async () => {
  const playbook = { ...organization, id: "proposal-playbook", asset_id: "playbook-research-assistant", candidate_version: "pb-2", asset: { kind: "playbook", name: "Research Assistant", scope: "Working instructions of Research Assistant", content: { instructions: "Keep the sources members hand back." } } } as unknown as ProposalItem;
  const predicts = { change: "Combining a member's source-based report, the answer keeps its source references.", not_when: "An answer with no member report to combine." };
  const { deps: replay } = deps({ ...finding("playbook-research-assistant", "synthesis", "research-assistant"), content: "practice", layer: "member", predicts });
  const first = { ...capture, input_count: 1, input: "What does stamp duty cost?", units: [] };
  const seen: { system: string; prompt: string }[] = [];
  const models = {
    getModel: () => ({}),
    completeSimple: async (_model: unknown, context: { systemPrompt: string; messages: { content: string }[]; tools?: { name: string }[] }) => {
      const prompt = context.messages[0]!.content;
      seen.push({ system: context.systemPrompt, prompt });
      if (context.tools?.some((tool) => tool.name === "record_applies")) return { content: [{ type: "toolCall", name: "record_applies", arguments: { applies: "no", why: "it answered from a skill alone; no member's report to combine." } }] };
      return { content: [{ type: "toolCall", name: "record_comparison", arguments: { worse: "neither", reasons: "Both give 0.05% on sells." } }] };
    },
  } as unknown as Models;
  const verdict = await replayCandidate({
    ...replay,
    models,
    engine: { ...replay.engine, experience: async () => ({ transcript: first }) } as unknown as EngineClient,
    sandbox: async (_config, _task, candidate) => ({ process: candidate ? "Answered with the candidate." : "Answered from the skill, alone.", answer: "Stamp duty is 0.05% on sells.", reads: [], limited: false }),
  }, playbook, "art-capture", "protection");
  assert.equal(verdict.status, "kept", verdict.reasons);
  assert.equal(verdict.applies, "no", "a lookup answered alone has no member report to combine");
  assert.match(verdict.reasons, /Whether this work has the situation the change is for: no, it answered from a skill alone/, "with the condition that decided it");
  const relevance = seen.filter((item) => item.system.startsWith("You read one piece of work and a change"));
  assert.equal(relevance.length, 1);
  assert.match(relevance[0]!.prompt, /Combining a member's source-based report/);
  assert.match(relevance[0]!.prompt, /Answered from the skill, alone\./, "it reads the run with the original assets");
  assert.match(relevance[0]!.prompt, /The step of it that ran: The conversation's own turn ran again/, "and what ran, which says whether members' reports were combined");
  assert.match(relevance[0]!.prompt, /The work's final answer, which the change would act on .*\nStamp duty is 0\.05% on sells\./, "and the answer the change would act on, apart from how the work went");
  assert.ok(!relevance[0]!.prompt.includes("Answered with the candidate."), "and not the candidate's");
  assert.ok(seen.filter((item) => item.system.startsWith("You compare two answers")).every((item) => !item.prompt.includes(predicts.change)), "the comparison stays blind to what the change is for");
});

test("a learning study reads what the platform told an agent in the work it was given, as it stood when the step ended (§218)", async () => {
  // The conversation's prompt as its record leaves it: set at the start, a section replaced and one removed later.
  const system = (sections: Record<string, string | null>) => ({ role: "system", content: "", sections, timestamp: 0 }) as unknown as Message;
  const record = [system({ role: "You are the research copilot.", work: "Working with work units:\n- summarize what matters rather than repeating it.", today: "2026-11-05" }), { role: "user", content: "Check the costs.", timestamp: 0 } as Message, system({ today: null, instructions: "<instructions>\nCite sources.\n</instructions>" })];
  const reads: [string, number][] = [];
  const captured = { source: { root: "7/r1" }, transcript: { ...capture, _original: { process: capture.process, answer: capture.answer, conversation: "7", boundaries: turn("7", 30) } } };
  const engine = { brief: async () => ({ request: { kind: "learning", feedback_refs: ["art-capture"] } }), experience: async () => captured } as unknown as EngineClient;
  const [, tool] = probeExtension(engine, () => deps(finding("organization", "synthesis", "research-assistant")).deps, async (conversation, at) => (reads.push([conversation, at]), record)).tools!;
  const run = (args: object, binding: object = { kind: "study", studyId: "study-1" }) =>
    (tool as unknown as { execute: (args: object, api: object, context: object) => Promise<{ output: { text: string }[] }> }).execute({ feedback_ref: "art-capture", node: "research-assistant", ...args }, { conversationId: "conversation-1", snapshot: async () => binding }, {}).then((result) => JSON.parse(result.output[0]!.text));
  const listed = await run({});
  assert.deepEqual(reads, [["7", 42]], "the conversation as it stood at its last entry in the capture");
  assert.deepEqual(listed.sections.map((item: { section: string; whose: string }) => [item.section, item.whose]), [["role", "the platform's"], ["work", "the platform's"], ["instructions", "the agent's own"]], "a removed section is gone, a later one is there");
  const work = await run({ section: "work" });
  assert.match(work.text, /summarize what matters rather than repeating it/);
  await assert.rejects(run({ section: "today" }), /No section today/);
  const searched = await run({ keyword: "REPEATING" });
  assert.deepEqual(searched.lines, [{ section: "work", whose: "the platform's", line: "- summarize what matters rather than repeating it." }], "a behavior's rules found across sections, whatever the case");
  await assert.rejects(run({ node: "agent-pricer" }), /No part of this work was done by agent-pricer/);
  await assert.rejects(run({}, { kind: "workspace" }), /Only a learning study reads an agent's prompt/);
  await assert.rejects(run({ feedback_ref: "art-elsewhere" }), /feedback references/);
});

test("T1-10: superseded or plan-less Planner runs do not block replaying the active Planner run or a plan_set plan", async () => {
  const replayed: string[] = [];
  const plannerMock = async (_record: unknown, planId: string) => {
    replayed.push(planId);
    const cost = { ms: 1, calls: 1, tools: 0 };
    return { value: { before: { answer: "old", process: "old", cost }, after: { answer: "new", process: "new", cost }, runs: 2 } };
  };
  const plannerCandidate: ProposalItem = {
    id: "proposal-planner",
    asset_id: "playbook-agent-planner",
    source: "study-learning",
    rationale: "Keep dependencies explicit.",
    asset: { kind: "playbook", name: "Planner Playbook", scope: "planning", content: { instructions: "Depend on prior deliveries." } },
    parent_version: "v1",
    candidate_version: "v2",
    refs: [],
    state: "draft",
    standing: "checking",
    created: 0,
    reviews: [],
    replays: [],
    distinct_from: [],
  } as unknown as ProposalItem;

  // Case 1: one active plan-linked Planner run + one superseded run + one proposal.none run -> replays p1 cleanly.
  const mixedTranscript = {
    ...capture,
    _original: { input: "Check data then screen." },
    planner: [
      { plan: null, superseded: true, outcome: "superseded", execution, position: { caller: "research-assistant" }, _original: { input: "Old brief", conversation: "10" } },
      { plan: null, superseded: false, outcome: "none", execution, position: { caller: "research-assistant" }, _original: { input: "None brief", conversation: "11" } },
      { plan: "p1", execution, position: { caller: "research-assistant" }, _original: { input: "Active brief", conversation: "12" } },
    ],
  };
  const base = deps(finding("playbook-agent-planner", "decomposition", "agent-planner")).deps;
  const replayDeps = {
    ...base,
    engine: { ...base.engine, experience: async () => ({ transcript: mixedTranscript }) } as unknown as EngineClient,
    planner: plannerMock,
  };
  const verdict = await replayCandidate(replayDeps, plannerCandidate, "art-capture");
  assert.notEqual(verdict.status, "not_replayed", verdict.reasons);
  const paired = await planPair(replayDeps, "art-capture", [{}, {}]);
  assert.ok("value" in paired, "reason" in paired ? paired.reason : "");
  assert.deepEqual(replayed, ["p1", "p1"]);

  // Case 2: a plan_set plan accompanied by a declined (plan: null, outcome: none) Planner run falls through to setPlan cleanly.
  replayed.length = 0;
  const setPlanTranscript = {
    ...capture,
    _original: { input: "Check data then screen." },
    plans: [{ id: "p2", _original: { definition: { id: "p2", goal: "Check", revision: 1, state: "active", steps: [] } } }],
    planner: [
      { plan: null, superseded: false, outcome: "none", execution, position: { caller: "research-assistant" }, _original: { input: "Declined brief", conversation: "15" } },
    ],
  };
  const setPair = await planPair({
    ...base,
    engine: { ...base.engine, experience: async () => ({ transcript: setPlanTranscript }) } as unknown as EngineClient,
    planner: plannerMock,
  }, "art-capture", [{}, {}]);
  assert.ok("value" in setPair, "reason" in setPair ? setPair.reason : "");
  assert.deepEqual(replayed, ["p2"]);
});
