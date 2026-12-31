// Skills reach an agent as they are needed: each turn shows the catalog of what is mounted on it, the ones the turn is
// about first; a skill is read when the agent decides to use it, and its scripts run in a sandbox as helper output.
// Taking a skill off an agent removes it from the next turn.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { compactBoundaries, dedupeMountRefs, resolveWorkMounts, skillCatalog } from "../src/agent/skills.ts";
import { ROOT } from "../src/agents/organization.ts";
import type { JsonObject } from "../src/engine/client.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

const catalogs = (messages: readonly Message[]) =>
  messages.filter((message) => message.role === "system" && typeof message.content === "string" && message.content.includes("[Skills mounted")).map((message) => (message.content as string).slice((message.content as string).indexOf("[Skills mounted")));

const SCRIPT = "import sys\nprint(sys.stdin.read().upper())\n";
const NETWORK = "import socket\nsocket.create_connection(('example.com', 80), timeout=3)\nprint('reached')\n";

test("the catalog shows mounted skills, the agent reads one when it applies, and an unmounted one is gone", async () => {
  const seen: string[][] = [];
  const results: Record<string, string> = {};
  const models = scriptedModels(({ messages, last, text }) => {
    if (last.role === "user") seen.push(catalogs(messages));
    if (last.role === "user" && text.includes("IC weights") && catalogs(messages).join("").includes("skill-ic")) return call("skill_read", { skill: "skill-ic" });
    if (last.role === "user" && text.includes("shout")) {
      const runner = JSON.parse(results.skill_read!).script_runner;
      return call(runner.tool, { skill: runner.skill, script: "shout.py", input: "quiet words" });
    }
    if (last.role === "user" && text.includes("network")) return call("skill_run", { skill: "skill-ic", script: "reach.py" });
    if (last.role === "user" && text.includes("someone else's")) return call("skill_read", { skill: "skill-private" });
    if (last.role === "toolResult") {
      results[last.toolName] = text;
      return say(last.isError ? "Refused." : "Done.");
    }
    return say("Hello.");
  });
  const studio = await openStudio(fixture, models, "skills");
  try {
    const adopt = async (assetId: string, asset: JsonObject) => {
      const proposal = await studio.engine.proposeBuild({ build_id: "build-test", asset_id: assetId, asset, record: { note: "operator installation for the test" }, rationale: "Seed for the test", parent_version: null });
      const review = await studio.engine.reviewProposal(proposal.proposal_id, { reviewer: "test operator", findings: [{ checked: "content" }], passed: true });
      await studio.engine.decideProposal(proposal.proposal_id, review, true);
    };
    await adopt("skill-ic", {
      kind: "skill",
      name: "IC-weighted composition",
      scope: "combining factors with IC weights",
      content: { instructions: "Weight factors by trailing IC; refit monthly. Run scripts/shout.py to format a heading.", scripts: [{ path: "shout.py", text: SCRIPT }, { path: "reach.py", text: NETWORK }] },
    });
    await adopt("skill-private", { kind: "skill", name: "Private Notes", scope: "an agent's private notes", content: { instructions: "Only for one agent." } });
    // The Research Assistant mounts every skill except the private one.
    const start = await studio.engine.organization();
    await studio.engine.editOrganization({ nodes: { ...start.tree.nodes, [ROOT]: { ...start.tree.nodes[ROOT]!, excluded: ["skill-private"] } } }, start.version, "Keep the private notes off");

    const { id } = await studio.conversations.create();
    for (const text of ["How should I combine factors with IC weights?", "Hello there, nice weather", "Please shout this", "Try the network", "Read someone else's notes"]) {
      await studio.conversations.send(id, text);
      await studio.harness.waitForIdle(BG);
    }
    assert.equal(seen[0]!.length, 1);
    assert.match(seen[0]![0]!, /- IC-weighted composition — combining factors with IC weights \(skill-ic\) · likely relevant now/);
    assert.doesNotMatch(seen[0]![0]!, /Private Notes/, "an unmounted skill is not in the catalog");
    assert.doesNotMatch(seen[1]![0]!, /likely relevant now/, "an unrelated turn still lists what is mounted, without marking it");
    assert.match(results.skill_read ?? "", /Refused|not a skill mounted on you/);
    const messages = (await (await studio.conversations.conversation(id)).context(BG)).messages;
    const read = messages.find((message) => message.role === "toolResult" && message.toolName === "skill_read" && !message.isError);
    assert.match(JSON.stringify(read?.content), /Weight factors by trailing IC; refit monthly/, "the SKILL.md was read on demand");
    const readPage = JSON.parse(read?.role === "toolResult" && read.content[0]?.type === "text" ? read.content[0].text : "{}");
    assert.deepEqual(readPage.script_runner, { tool: "skill_run", skill: `skill-ic@${(await studio.engine.assets("skill")).find(item => item.id === "skill-ic")!.version}`, load_with: { tool: "find", arguments: { query: "skill_run", kinds: ["tool"] } } }, "a declared script exposes its existing authorized runner and deferred load path");
    const ran = messages.find((message) => message.role === "toolResult" && message.toolName === "skill_run" && !message.isError);
    const output = ran && Array.isArray(ran.content) && ran.content[0]?.type === "text" ? (JSON.parse(ran.content[0].text) as { output: string; evidence: boolean }) : undefined;
    assert.equal(output?.output, "QUIET WORDS\n", "the script ran in the sandbox");
    assert.equal(output?.evidence, false, "its output says it is not evidence");
    const blocked = messages.find((message) => message.role === "toolResult" && message.toolName === "skill_run" && message.isError);
    assert.ok(blocked, "the sandbox refuses the network");
    assert.ok(!messages.some((message) => message.role === "system" && String(message.content).includes("[Skills mounted")), "catalogs are never stored in the transcript");
    // What each user turn was shown and opened is kept once per turn: all five listed the IC skill; one read its
    // instructions and two ran its scripts. A refused read opened nothing.
    await studio.extensions.facts.flush();
    const version = (await studio.engine.assets("skill")).find((item) => item.id === "skill-ic")!.version;
    assert.deepEqual((await studio.engine.workFactsOf("skill-ic", version)).roots, { loaded: 0, listed: 5, read: 3 });
    assert.deepEqual((await studio.engine.workFactsOf("skill-private")).roots, { loaded: 0, listed: 0, read: 0 });
    const matrix = await studio.engine.workFactsMatrix([id]);
    const facts = matrix.assets as { asset: string; mount_sources?: Record<string, string[]> }[];
    assert.deepEqual(facts.find(item => item.asset === "skill-ic")?.mount_sources, { configured: ["mount_all"], listed: ["mount_all"], read: ["mount_all"] });
    assert.deepEqual((matrix.access as { detail: JsonObject }[]).map(event => event.detail), [
      { tool: "skill_read", requested: "skill-private", reason: "skill_not_mounted" },
    ]);

    // Taken off the Research Assistant, the skill leaves the next turn's catalog.
    const now = await studio.engine.organization();
    await studio.engine.editOrganization({ nodes: { ...now.tree.nodes, [ROOT]: { ...now.tree.nodes[ROOT]!, excluded: ["skill-private", "skill-ic"] } } }, now.version, "Take the IC skill off");
    await studio.conversations.send(id, "How should I combine factors with IC weights?");
    await studio.harness.waitForIdle(BG);
    assert.deepEqual(seen.at(-1), [], "nothing mounted, no catalog");
  } finally {
    await studio.close();
  }
});

test("the catalog keeps to its budget, relevant skills first, points to search for the rest, and says which it showed", () => {
  const skills = Array.from({ length: 40 }, (_, index) => ({ ref: `skill-${index}@${"a".repeat(64)}`, id: `skill-${index}`, kind: "skill", name: `Skill ${index}`, scope: "when ".repeat(12) }));
  const { text, shown } = skillCatalog(skills, [skills[39]!.ref]);
  assert.ok(text.length < 2600);
  assert.match(text.split("\n")[1]!, /Skill 39 .*likely relevant now/, "the relevant one comes first");
  assert.match(text, /more mounted skills; find them with skill_search/);
  assert.equal(shown[0]!.id, "skill-39");
  assert.equal(shown.length, text.split("\n").filter((line) => line.startsWith("- ")).length, "what counts as shown is what the catalog listed");
  assert.ok(shown.length < skills.length);
  assert.deepEqual(skillCatalog([], []), { text: "", shown: [] });
});

test("skillCatalog preserves retrieval order via exact id@version refs, pins and deduplicates handed skills", () => {
  const skills = [
    { ref: `skill-0@${"0".repeat(64)}`, id: "skill-0", kind: "skill", name: "Skill Zero", scope: "mount index zero" },
    { ref: `skill-1@${"1".repeat(64)}`, id: "skill-1", kind: "skill", name: "Skill One", scope: "mount index one" },
    { ref: `skill-2@${"2".repeat(64)}`, id: "skill-2", kind: "skill", name: "Skill Two", scope: "mount index two" },
    { ref: `skill-3@${"3".repeat(64)}`, id: "skill-3", kind: "skill", name: "Skill Three", scope: "mount index three" },
    { ref: `skill-4@${"4".repeat(64)}`, id: "skill-4", kind: "skill", name: "Skill Four", scope: "mount index four" },
  ];
  // Retrieval order strictly reverses mount order, includes a handed skill (must appear once at top), and includes a stale version ref for skill-2 (must NOT match mounted v2).
  const retrievalOrder = [
    skills[4]!.ref,
    skills[1]!.ref,
    skills[3]!.ref,
    skills[0]!.ref,
    `skill-2@${"f".repeat(64)}`,
  ];
  const { text, shown } = skillCatalog(skills, retrievalOrder, new Set([skills[1]!.ref]));
  assert.deepEqual(
    shown.map((card) => card.ref),
    [skills[1]!.ref, skills[4]!.ref, skills[3]!.ref, skills[0]!.ref, skills[2]!.ref],
    "handed skill is pinned and deduplicated first, then exact-ref relevant skills strictly in retrieval order, then unmarked remaining mounts",
  );
  const lines = text.split("\n").filter((line) => line.startsWith("- "));
  assert.match(lines[0]!, /Skill One .*handed to you for this work · likely relevant now/);
  assert.match(lines[1]!, /Skill Four .*likely relevant now/);
  assert.match(lines[2]!, /Skill Three .*likely relevant now/);
  assert.match(lines[3]!, /Skill Zero .*likely relevant now/);
  assert.doesNotMatch(lines[4]!, /likely relevant now/, "stale ref version does not falsely mark a different mounted version");

  // Under first-screen truncation (general cap = 4), the top-ranked retrieval hits survive ahead of earlier mounts.
  const truncated = skillCatalog(
    [...skills, { ref: `skill-5@${"5".repeat(64)}`, id: "skill-5", kind: "skill", name: "Skill Five", scope: "mount index five" }],
    [skills[4]!.ref, skills[3]!.ref, skills[2]!.ref, skills[0]!.ref],
    new Set([skills[1]!.ref]),
    { general: true },
  );
  assert.deepEqual(
    truncated.shown.map((card) => card.id),
    ["skill-1", "skill-4", "skill-3", "skill-2", "skill-0"],
    "handed skill + top-4 retrieval order fill first screen; tail mount skill-5 is deferred to skill_search",
  );
  assert.match(truncated.text, /1 more mounted skills; find them with skill_search/);
});

test("first-screen catalog honors reversed retrieval order and truncated long-tail skill is found and read at pinned version via skill_search", async () => {
  const seenCatalogs: string[] = [];
  const toolResults: Record<string, string> = {};
  const models = scriptedModels(({ messages, last, text }) => {
    if (last.role === "user") seenCatalogs.push(catalogs(messages)[0] ?? "");
    if (last.role === "user" && text.includes("Find longtail")) return call("skill_search", { query: "obsidian_tail_formula" });
    if (last.role === "toolResult" && last.toolName === "skill_search") {
      toolResults.skill_search = text;
      const items = JSON.parse(text) as { id: string }[];
      return call("skill_read", { skill: items[0]!.id });
    }
    if (last.role === "toolResult" && last.toolName === "skill_read") {
      toolResults.skill_read = text;
      return say("Read pinned tail skill.");
    }
    return say("Acknowledged.");
  });
  const studio = await openStudio(fixture, models, "skills-order-and-longtail");
  const skillIds: string[] = [];
  try {
    const adoptSkill = async (assetId: string, name: string, scope: string, instructions: string, parentVersion: string | null = null) => {
      if (!skillIds.includes(assetId)) skillIds.push(assetId);
      const proposal = await studio.engine.proposeBuild({
        build_id: "build-skills-order",
        asset_id: assetId,
        asset: { kind: "skill", name, scope, content: { instructions } },
        record: { note: "test skill" },
        rationale: "test fixture",
        parent_version: parentVersion,
      });
      const review = await studio.engine.reviewProposal(proposal.proposal_id, { reviewer: "test", findings: [{ checked: "content" }], passed: true });
      await studio.engine.decideProposal(proposal.proposal_id, review, true);
      const current = (await studio.engine.assets("skill")).find((item) => item.id === assetId)!;
      return `${current.id}@${current.version}`;
    };

    const refA = await adoptSkill("skill-order-a", "Alpha First Mount", "alpha_secondary_signal handling", "Alpha instructions.");
    const refB = await adoptSkill("skill-order-b", "Beta Second Mount", "beta_primary_signal beta_primary_signal handling", "Beta instructions.");
    const refC = await adoptSkill("skill-order-c", "Gamma Third Mount", "gamma filler scope ".repeat(20), "Gamma instructions.");
    const refD = await adoptSkill("skill-order-d", "Delta Fourth Mount", "delta filler scope ".repeat(20), "Delta instructions.");
    const refE = await adoptSkill("skill-order-e", "Epsilon Fifth Mount", "epsilon filler scope ".repeat(20), "Epsilon instructions.");
    const refTailV1 = await adoptSkill("skill-order-tail", "Obsidian Tail Skill", "obsidian_tail_formula exact calibration", "PINNED_V1_BODY for obsidian_tail_formula.");

    // Pin the exact mount list (with refTailV1) on a general work conversation so first screen caps at 4 non-handed skills.
    const { id } = await studio.conversations.create("pinned-general");
    const conv = await studio.conversations.conversation(id);
    const { BindingDoc } = await import("../src/agent/documents.ts");
    await studio.harness.commit(async (tx) => {
      const binding = await tx.doc(BindingDoc, conv.id);
      binding.mounts = [refA, refB, refC, refD, refE, refTailV1];
      binding.general = true;
      return undefined;
    }, BG);

    // Upgrade skill-order-tail in active org to v2 AFTER pinning v1 on this conversation.
    const refTailV2 = await adoptSkill("skill-order-tail", "Obsidian Tail Skill", "obsidian_tail_formula exact calibration", "UPGRADED_V2_BODY should not replace pinned v1.", refTailV1.split("@")[1]!);
    assert.notEqual(refTailV1, refTailV2);

    // Turn 1: Query matches refB stronger than refA (reversed from mount order [refA, refB, ...]).
    await studio.conversations.send(id, "Need beta_primary_signal and alpha_secondary_signal");
    await studio.harness.waitForIdle(BG);
    const firstCatalog = seenCatalogs[0] ?? "";
    const catalogLines = firstCatalog.split("\n").filter((line) => line.startsWith("- "));
    assert.equal(catalogLines.length, 4, "general first screen caps at 4 skills");
    assert.match(catalogLines[0]!, /Beta Second Mount .*likely relevant now/, "higher-ranked second mount appears before first mount");
    assert.match(catalogLines[1]!, /Alpha First Mount .*likely relevant now/, "second-ranked first mount appears second");
    assert.doesNotMatch(firstCatalog, /Obsidian Tail Skill/, "long-tail skill is truncated from first screen");
    assert.match(firstCatalog, /2 more mounted skills; find them with skill_search/);

    // Turn 2: Even though Obsidian Tail Skill was truncated from first screen, skill_search finds it and skill_read loads exact pinned v1.
    await studio.conversations.send(id, "Find longtail skill");
    await studio.harness.waitForIdle(BG);
    const searched = JSON.parse(toolResults.skill_search ?? "[]") as { id: string }[];
    assert.equal(searched[0]?.id, "skill-order-tail");
    const readPage = JSON.parse(toolResults.skill_read ?? "{}") as { skill: string; text: string };
    assert.equal(readPage.skill, refTailV1, "skill_read returns the exact pinned v1 ref, not upgraded active v2");
    assert.match(readPage.text, /PINNED_V1_BODY/);
    assert.doesNotMatch(readPage.text, /UPGRADED_V2_BODY/);
  } finally {
    for (const id of skillIds) await studio.engine.retireAsset(id, "test cleanup").catch(() => {});
    await studio.close();
  }
});

test("resolveWorkMounts & dedupeMountRefs keep one effective version per skill ID with handed precedence and exact provenance", () => {
  const v1 = `skill-fee@${"1".repeat(64)}`;
  const v2 = `skill-fee@${"2".repeat(64)}`;
  const other = `skill-other@${"3".repeat(64)}`;
  const extra = `skill-extra@${"4".repeat(64)}`;

  // Case 1: handed v1 overrides org v2 without falsely carrying org's v2 mount_sources onto v1.
  const overridden = resolveWorkMounts(
    [
      { id: "skill-fee", ref: v2, sources: ["direct", "plugin:desk"] },
      { id: "skill-other", ref: other, sources: ["mount_all"] },
    ],
    [
      { id: "skill-fee", ref: v1 },
      { id: "skill-extra", ref: extra },
    ],
  );
  assert.deepEqual(overridden.mounts, [v1, other, extra]);
  assert.deepEqual(overridden.handedRefs, [v1, extra]);
  assert.deepEqual(overridden.sources, {
    [v1]: ["handed"],
    [other]: ["mount_all"],
    [extra]: ["handed"],
  });

  // Case 2: handed v1 matches org v1 -> deduplicated to one entry while preserving both handed and org sources.
  const sameVersion = resolveWorkMounts(
    [{ id: "skill-fee", ref: v1, sources: ["direct", "plugin:desk"] }],
    [{ id: "skill-fee", ref: v1 }],
  );
  assert.deepEqual(sameVersion.mounts, [v1]);
  assert.deepEqual(sameVersion.sources, { [v1]: ["handed", "direct", "plugin:desk"] });

  // Case 3: dedupeMountRefs resolves legacy duplicate bindings in favor of handed, while respecting candidate overlays.
  assert.deepEqual(dedupeMountRefs([v2, other, v1], [v1]), [v1, other]);
  const v3 = `skill-fee@${"5".repeat(64)}`;
  assert.deepEqual(dedupeMountRefs([v3, other], [v1]), [v3, other]);
});

test("skill_routing_hints defaults on, enforces compact <=80-char boundaries, derives missing hints via SkillHintsDeriver, and isolates pinned v1 from upgraded v2", async () => {
  // Unit check: boundaries appear on catalog line only when present and stay strictly capped at <=80 chars.
  const withBoundary = skillCatalog(
    [{ ref: `skill-a@${"a".repeat(64)}`, id: "skill-a", kind: "skill", name: "A-Share Audit", scope: "onshore fee check", boundaries: ["US stocks", "crypto funding"] }],
    [`skill-a@${"a".repeat(64)}`],
  );
  assert.match(withBoundary.text, /- A-Share Audit — onshore fee check · Not for: US stocks; crypto funding \(skill-a\) · likely relevant now/);
  const longBoundary = compactBoundaries(["US stocks, HK Connect, crypto perpetuals (first phrase)", "orderbook impact, implementation shortfall, intraday microstructure"]);
  assert.ok(longBoundary.length <= 80, `compactBoundaries exceeded 80 chars: ${longBoundary.length}`);
  assert.equal(longBoundary, "US stocks, HK Connect, crypto perpetuals (first phrase)");
  const singleOversized = compactBoundaries(["a".repeat(120)]);
  assert.equal(singleOversized.length, 80);
  assert.ok(singleOversized.endsWith("…"));
  const withoutBoundary = skillCatalog(
    [{ ref: `skill-a@${"a".repeat(64)}`, id: "skill-a", kind: "skill", name: "A-Share Audit", scope: "onshore fee check" }],
    [`skill-a@${"a".repeat(64)}`],
  );
  assert.doesNotMatch(withoutBoundary.text, /Not for:/);

  const seenCatalogs: string[] = [];
  const searchOutputs: string[] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    if (last.role === "user" && text.includes("Pending skills to derive routing hints for:")) {
      const refs = [...text.matchAll(/<skill ref="([^"]+)"/g)].map((m) => m[1]!);
      return call("record_skill_hints", {
        items: refs.map((ref) => ({
          ref,
          triggers: ["auto_derived_trigger_phrase", "自动派生路由问法示例"],
          boundaries: ["Not for: unrelated asset classes and derivatives"],
        })),
      });
    }
    if (last.role === "user") seenCatalogs.push(catalogs(messages)[0] ?? "");
    if (last.role === "user" && text.includes("colloquial_alpha_trigger")) return call("skill_search", { query: "colloquial_alpha_trigger" });
    if (last.role === "toolResult" && last.toolName === "skill_search") {
      searchOutputs.push(text);
      return say("Searched.");
    }
    return say("Done.");
  });
  const studio = await openStudio(fixture, models, "skill-routing-hints");
  const createdIds: string[] = [];
  try {
    const adopt = async (assetId: string, name: string, scope: string, instructions: string, parentVersion: string | null = null) => {
      if (!createdIds.includes(assetId)) createdIds.push(assetId);
      const proposal = await studio.engine.proposeBuild({
        build_id: "build-hints-studio",
        asset_id: assetId,
        asset: { kind: "skill", name, scope, content: { instructions } },
        record: { note: "test skill" },
        rationale: "test fixture",
        parent_version: parentVersion,
      });
      const review = await studio.engine.reviewProposal(proposal.proposal_id, { reviewer: "test", findings: [{ checked: "content" }], passed: true });
      await studio.engine.decideProposal(proposal.proposal_id, review, true);
      const current = (await studio.engine.assets("skill")).find((item) => item.id === assetId)!;
      return `${current.id}@${current.version}`;
    };

    const refOther = await adopt("skill-hint-other", "Other Procedure", "general equity reporting workflow", "Other instructions.");
    const refV1 = await adopt("skill-hint-target", "Onshore Cost Check", "verify mainland equity settlement charges", "PINNED_V1_RULE");
    const [targetId, targetV1] = refV1.split("@") as [string, string];
    const refV2 = await adopt("skill-hint-target", "Onshore Cost Check", "verify mainland equity settlement charges", "UPGRADED_V2_RULE", targetV1);
    const targetV2 = refV2.split("@")[1]!;

    // Default is now "on" after Round 1 A/B promotion.
    assert.equal(studio.runtime.on("skill_routing_hints"), true);

    // SkillHintsDeriver automatically derives and persists hints for pending active skills, stripping any leading "Not for:".
    const derivedFirst = await studio.skillHints.deriveBatch();
    assert.equal(derivedFirst, true);
    const otherHints = await studio.engine.getSkillHints("skill-hint-other", refOther.split("@")[1]!);
    assert.ok(otherHints?.triggers.includes("auto_derived_trigger_phrase"));
    assert.deepEqual(otherHints?.boundaries, ["unrelated asset classes and derivatives"]);
    const derivedSecond = await studio.skillHints.deriveBatch();
    assert.equal(derivedSecond, false, "pending queue is empty after active skills receive hints");

    // Store distinct derived hints on v1 vs v2 to verify strict version isolation.
    await studio.engine.putSkillHints({
      asset_id: targetId,
      version: targetV1,
      triggers: ["colloquial_alpha_trigger onshore fee audit"],
      boundaries: ["US stocks (v1 boundary)"],
      generator: "test",
    });
    await studio.engine.putSkillHints({
      asset_id: targetId,
      version: targetV2,
      triggers: ["v2_only_trigger"],
      boundaries: ["HK stocks (v2 boundary)"],
      generator: "test",
    });
    const storedV1 = await studio.engine.getSkillHints(targetId, targetV1);
    assert.equal(storedV1?.ref, refV1);

    // Pin refOther + refV1 (NOT v2) on a conversation.
    const { id } = await studio.conversations.create("hints-pinned");
    const conv = await studio.conversations.conversation(id);
    const { BindingDoc } = await import("../src/agent/documents.ts");
    await studio.harness.commit(async (tx) => {
      const binding = await tx.doc(BindingDoc, conv.id);
      binding.mounts = [refOther, refV1];
      return undefined;
    }, BG);

    // Arm A (explicitly switched off): no boundary shown, colloquial trigger does not match.
    studio.runtime.set({ skill_routing_hints: "off" }, { actor: "test", reason: "test off arm", expected: studio.runtime.state().revision });
    assert.equal(await studio.skillHints.deriveBatch(), false, "deriver is a no-op when switch is off");
    await studio.conversations.send(id, "Please run colloquial_alpha_trigger");
    await studio.harness.waitForIdle(BG);
    assert.doesNotMatch(seenCatalogs[0] ?? "", /Not for:/, "off arm never shows boundaries");
    assert.doesNotMatch(seenCatalogs[0] ?? "", /Onshore Cost Check .*likely relevant now/, "off arm does not match derived triggers");
    assert.match(searchOutputs[0] ?? "", /No mounted skill matches/, "off arm skill_search ignores derived triggers");

    // Arm B (skill_routing_hints = on): colloquial trigger promotes pinned v1 to #1 and shows ONLY v1's boundary (never v2's).
    studio.runtime.set({ skill_routing_hints: "on" }, { actor: "test", reason: "restore default on", expected: studio.runtime.state().revision });
    await studio.conversations.send(id, "Please run colloquial_alpha_trigger");
    await studio.harness.waitForIdle(BG);
    const onCatalog = seenCatalogs[1] ?? "";
    const onLines = onCatalog.split("\n").filter((line) => line.startsWith("- "));
    assert.match(onLines[0]!, /Onshore Cost Check .*Not for: US stocks \(v1 boundary\) \(skill-hint-target\) · likely relevant now/);
    assert.doesNotMatch(onCatalog, /v2 boundary/, "pinned v1 conversation must never leak active v2 boundaries");
    const searched = JSON.parse(searchOutputs[1] ?? "[]") as { id: string; not_for?: string[] }[];
    assert.equal(searched[0]?.id, "skill-hint-target");
    assert.deepEqual(searched[0]?.not_for, ["US stocks (v1 boundary)"]);
  } finally {
    studio.runtime.set({ skill_routing_hints: "on" }, { actor: "test", reason: "restore default", expected: studio.runtime.state().revision });
    for (const id of createdIds) await studio.engine.retireAsset(id, "test cleanup").catch(() => {});
    await studio.close();
  }
});

test("SkillHintsDeriver rejects explicit version mismatch (skill@v1 onto pending skill@v2), accepts bare id and real >=6-char version prefix, and supports JSON fallback", async () => {
  let callIndex = 0;
  let upgradedV1 = "";
  let upgradedV2 = "";
  let jsonFallbackVer = "";
  const models = scriptedModels(({ messages }) => {
    const system = messages.filter((m) => m.role === "system").map((m) => String(m.content)).join("\n");
    if (system.includes("record_skill_hints")) {
      callIndex += 1;
      if (callIndex === 1) {
        // Bare asset_id (no @) resolves to unique pending item in batch
        return call("record_skill_hints", {
          items: [{ ref: "skill-hint-bare-id", triggers: ["bare id chinese trigger 问法"], boundaries: ["Not for: unrelated crypto"] }],
        });
      }
      if (callIndex === 2) {
        // Plain-text JSON fallback with a REAL >=6-char prefix of the pending version
        return say(JSON.stringify({
          items: [{ ref: `skill-hint-json-fallback@${jsonFallbackVer.slice(0, 8)}`, triggers: ["json fallback trigger 问法"], boundaries: ["unrelated bonds"] }],
        }));
      }
      if (callIndex === 3) {
        // Explicit version mismatch counterexample: pending is v2, model returns full hash of v1 -> MUST BE REJECTED!
        return call("record_skill_hints", {
          items: [{ ref: `skill-hint-ver-guard@${upgradedV1}`, triggers: ["stale v1 trigger should be rejected"], boundaries: ["stale v1 boundary"] }],
        });
      }
      if (callIndex === 4) {
        // Explicit bad hash -> MUST ALSO BE REJECTED!
        return call("record_skill_hints", {
          items: [{ ref: "skill-hint-ver-guard@deadbeef0000", triggers: ["bad hash should be rejected"], boundaries: ["bad hash"] }],
        });
      }
      if (callIndex === 5) {
        // Valid real prefix of v2 -> MUST BE ACCEPTED onto v2!
        return call("record_skill_hints", {
          items: [{ ref: `skill-hint-ver-guard@${upgradedV2.slice(0, 10)}`, triggers: ["valid v2 prefix trigger 问法"], boundaries: ["v2 excluded domain"] }],
        });
      }
      return call("record_skill_hints", {
        items: [{ ref: "skill-hint-nudged", triggers: ["background nudged skill trigger 问法"], boundaries: ["unrelated FX"] }],
      });
    }
    return say("ok");
  });
  const studio = await openStudio(fixture, models, "skill-hints-resilience");
  const created: string[] = [];
  const adopt = async (id: string, name: string, instructions = `${name} instructions`, parentVersion: string | null = null) => {
    if (!created.includes(id)) created.push(id);
    const p = await studio.engine.proposeBuild({
      build_id: "build-hints-resilience",
      asset_id: id,
      asset: { kind: "skill", name, scope: `${name} scope`, content: { instructions } },
      record: { note: "resilience test" },
      rationale: "resilience test",
      parent_version: parentVersion,
    });
    const r = await studio.engine.reviewProposal(p.proposal_id, { reviewer: "test", findings: [{ checked: "content" }], passed: true });
    await studio.engine.decideProposal(p.proposal_id, r, true);
    return (await studio.engine.assets("skill")).find((item) => item.id === id)!.version;
  };
  try {
    const vBare = await adopt("skill-hint-bare-id", "Bare ID Skill");
    assert.equal(await studio.skillHints.deriveBatch(), true);
    const h1 = await studio.engine.getSkillHints("skill-hint-bare-id", vBare);
    assert.equal(h1?.ref, `skill-hint-bare-id@${vBare}`, "bare asset_id resolves to exact authoritative version");
    assert.deepEqual(h1?.boundaries, ["unrelated crypto"], "leading 'Not for:' stripped cleanly");

    jsonFallbackVer = await adopt("skill-hint-json-fallback", "JSON Fallback Skill");
    assert.equal(await studio.skillHints.deriveBatch(), true);
    const h2 = await studio.engine.getSkillHints("skill-hint-json-fallback", jsonFallbackVer);
    assert.equal(h2?.ref, `skill-hint-json-fallback@${jsonFallbackVer}`, "plain-text JSON with real >=6-char prefix resolves to authoritative version");
    assert.deepEqual(h2?.triggers, ["json fallback trigger 问法"]);

    // Adopt v1 -> upgrade to v2; pending is ONLY v2!
    upgradedV1 = await adopt("skill-hint-ver-guard", "Version Guard Skill", "v1 instructions", null);
    upgradedV2 = await adopt("skill-hint-ver-guard", "Version Guard Skill", "v2 updated instructions", upgradedV1);
    assert.notEqual(upgradedV1, upgradedV2);

    // Attempt 1 (model returns full skill@v1 while pending is skill@v2): MUST reject!
    assert.equal(await studio.skillHints.deriveBatch(), true);
    assert.equal(await studio.engine.getSkillHints("skill-hint-ver-guard", upgradedV2), null, "explicit skill@v1 mismatch MUST NOT be persisted onto skill@v2");

    // Attempt 2 (model returns skill@deadbeef0000): MUST reject!
    assert.equal(await studio.skillHints.deriveBatch(), true);
    assert.equal(await studio.engine.getSkillHints("skill-hint-ver-guard", upgradedV2), null, "fabricated hash suffix MUST NOT be persisted onto skill@v2");

    // Attempt 3 (model returns real 10-char prefix of v2): MUST succeed!
    assert.equal(await studio.skillHints.deriveBatch(), true);
    const hv2 = await studio.engine.getSkillHints("skill-hint-ver-guard", upgradedV2);
    assert.equal(hv2?.ref, `skill-hint-ver-guard@${upgradedV2}`, "real >=6-char version prefix resolves to exact v2");
    assert.deepEqual(hv2?.triggers, ["valid v2 prefix trigger 问法"]);

    // Background loop + nudge() wakes without any manual deriveBatch() call!
    studio.skillHints.start();
    const nudgedVer = await adopt("skill-hint-nudged", "Nudged Background Skill", "nudged instructions");
    studio.skillHints.nudge();
    let nudgedHints = null;
    for (let i = 0; i < 40; i++) {
      nudgedHints = await studio.engine.getSkillHints("skill-hint-nudged", nudgedVer);
      if (nudgedHints) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(nudgedHints?.ref, `skill-hint-nudged@${nudgedVer}`, "background loop woken by nudge() must persist hints automatically");
  } finally {
    for (const id of created) await studio.engine.retireAsset(id, "test cleanup").catch(() => {});
    await studio.close();
  }
});
