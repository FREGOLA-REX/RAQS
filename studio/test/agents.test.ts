// Agents the user builds: Forge's gated build, the sandbox smoke test and its judge, adoption on the engine's asset
// plane, improving, rolling back and retiring, and running a published agent in a conversation and as a work unit.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import type { TaskId } from "@earendil-works/pi-durable";
import { BindingDoc, conversationId } from "../src/agent/documents.ts";
import { WorkDoc } from "../src/agent/work.ts";
import { ForgeDoc, judgeRun, type ForgeState } from "../src/agents/forge.ts";
import { BUILDER, ROOT } from "../src/agents/organization.ts";
import { CAPABILITIES, type Capability, checkDefinition, playbookId } from "../src/agents/roster.ts";
import { experience } from "../src/learning/experience.ts";
import type { Studio } from "../src/studio.ts";
import { startGateway } from "../src/http/server.ts";
import { call, type Fixture, openStudio, say, scopeOf, scriptedModels, startEngine, PLATFORM } from "./support.ts";


let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

const systemText = (messages: readonly Message[]) =>
  messages
    .filter((message) => message.role === "system")
    .map((message) => [typeof message.content === "string" ? message.content : "", ...Object.values(message.sections ?? {})].join("\n"))
    .join("\n");

const DEFINITION = {
  name: "研报精读员",
  role: { owns: ["Read broker reports and extract testable hypotheses with page citations"], notOwns: ["Running backtests", "Investment advice"] },
  instructions:
    "You read broker reports in the resource library section by section. For each report, list the testable hypotheses, the data each needs, and cite exact pages. Keep the author's claims apart from your own reading.",
  capabilities: ["research"],
  card: { summary: "Reads broker reports and turns them into testable hypotheses with page citations.", tags: ["研报", "假设"] },
  samples: ["Summarize the main factor-combination methods in the uploaded report.", "Which hypotheses in the report can be tested on our daily data?"],
};

const IMPROVED = { ...DEFINITION, instructions: `${DEFINITION.instructions} Quote one source sentence for every hypothesis.` };

test("the sandbox judge receives measured answer lengths and the configured reasoning level", async () => {
  const models = scriptedModels(({ text }) => {
    assert.match(text, /Host-measured final-answer lengths/);
    assert.match(text, /"whitespace_words":3,"unicode_code_points":10/);
    return call("record_verdict", { passed: true, reasons: "Within the stated limit." });
  });
  const complete = models.completeSimple.bind(models);
  const levels: unknown[] = [];
  models.completeSimple = (model, context, options) => {
    levels.push(options?.reasoning);
    return complete(model, context, options);
  };
  for (const thinking of ["high", "low", "off"] as const) {
    const result = await judgeRun(models, { provider: "faux", modelId: "faux-1", thinking }, DEFINITION as never, "At most 3 words", [say("one two 三🙂")], BG);
    assert.equal(result.passed, true);
    assert.deepEqual(result.answer_metrics, { whitespace_words: 3, unicode_code_points: 10 });
  }
  assert.deepEqual(levels, ["high", "low", undefined]);
});

function scripts(verdict: () => boolean, events: string[]) {
  return scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (system.includes("You judge one sandbox test")) return call("record_verdict", { passed: verdict(), reasons: verdict() ? "Did the task within scope." : "Invented page numbers." });
    if (system.includes("This is a sandbox test run")) {
      if (last.role === "user" && text.includes("Summarize")) return call("write", { path: "notes/x.md", content: "x" });
      return say("Within my scope: the report proposes IC-weighted and IC_IR-weighted combination (pp. 5-7).");
    }
    if (system.includes("You are Forge")) {
      if (last.role === "user") events.push(text);
      if (last.role === "user" && text.includes("Build a report reader")) {
        return call("forge_brief", {
          deliverable: "Testable hypotheses with page citations",
          trigger: "When a broker report is uploaded",
          inputs: "Resource library reports",
          audience: "The user",
          done_when: "Every hypothesis cites pages",
          out_of_scope: "Backtests and advice",
        });
      }
      if (last.role === "user" && text.includes("improve the existing agent")) return call("forge_draft", IMPROVED);
      if (last.role === "user" && /please draft|revise the draft|did not pass/i.test(text)) return call("forge_draft", DEFINITION);
      return say("ok");
    }
    // A long need in Chinese, as a copilot writes it: discovery must not depend on spaces between words.
    if (last.role === "user" && text.includes("hand the reading")) return call("agents_find", { query: "精读量化研报，熟悉多因子合成、因子检验和研究设计，能区分作者结论与待验证假设并引用原文页码" });
    if (last.role === "toolResult" && text.includes("研报精读员")) {
      const id = /"id":"(agent-[0-9a-f]+)"/.exec(text)![1]!;
      return call("work_start", { title: "精读", objective: "Read the uploaded report.", agent: id });
    }
    if (last.role === "user" && text.includes("Read the uploaded report")) return say("Read it.");
    return say("noted");
  });
}

async function phase(studio: Studio, id: string, wanted: ForgeState["phase"]) {
  const conversation = await studio.conversations.conversation(id);
  for (let tries = 0; tries < 600; tries++) {
    const state = await studio.harness.snapshot(ForgeDoc, conversation.id, BG);
    if (state?.phase === wanted) return state;
    await delay(25);
  }
  throw new Error(`Forge never reached ${wanted}: ${JSON.stringify(await studio.harness.snapshot(ForgeDoc, conversation.id, BG))}`);
}

test("definitions are checked: names unique, roles and samples present, capabilities known", () => {
  assert.throws(() => checkDefinition({ ...DEFINITION, samples: ["one"] } as never, []), /2 to 5 typical tasks/);
  assert.throws(() => checkDefinition({ ...DEFINITION, capabilities: ["root"] } as never, []), /unknown capabilities root/);
  // An over-long text is refused with its length and how much to cut, so a model can shorten it instead of resubmitting.
  assert.throws(() => checkDefinition({ ...DEFINITION, instructions: "x".repeat(12345) } as never, []), /these have 12345, so cut at least 345/);
  const ok = checkDefinition(DEFINITION as never, []);
  assert.throws(() => checkDefinition(DEFINITION as never, [{ id: "agent-x", version: "v", definition: ok, playbook: null }]), /taken on the roster/);
  assert.equal(checkDefinition(DEFINITION as never, [{ id: "agent-x", version: "v", definition: ok, playbook: null }], "agent-x").name, "研报精读员", "improving keeps the name");
});

test("Forge builds an agent through code-held gates, smoke-tests it in a sandbox and publishes the exact version", async () => {
  const events: string[] = [];
  const studio = await openStudio(fixture, scripts(() => true, events), "forge");
  try {
    const forge = await studio.conversations.createForge();
    const conversation = await studio.conversations.conversation(forge.id);
    await studio.conversations.send(forge.id, "Build a report reader agent");
    await studio.harness.waitForIdle(BG);
    assert.equal((await phase(studio, forge.id, "brief")).brief.deliverable, "Testable hypotheses with page citations");
    await assert.rejects(studio.forge.approve(conversation, BG), /no draft to approve/);

    await studio.forge.confirmBrief(conversation, false, BG);
    const review = await phase(studio, forge.id, "review");
    assert.equal(review.draft?.name, "研报精读员");
    await assert.rejects(studio.forge.publish(conversation, BG), /smoke test passed/);

    await studio.forge.approve(conversation, BG);
    const ready = await phase(studio, forge.id, "ready");
    assert.deepEqual(ready.smoke?.results.map((result) => result.passed), [true, true]);
    assert.equal(ready.smoke?.version, ready.draftVersion);
    await studio.harness.waitForIdle(BG);
    assert.ok(events.some((text) => text.includes("Every trial task passed")), "Forge hears the smoke result");
    assert.equal(studio.files.read("notes/x.md"), null, "the sandbox could not write the user's files");

    const gateway = await startGateway(studio, { port: 0 });
    try {
      const base = `http://127.0.0.1:${gateway.port}`;
      const trials = await fetch(`${base}/api/conversations/${forge.id}/forge/trials`).then((response) => response.json());
      assert.equal(trials.current, true);
      assert.equal(trials.trials.length, 2);
      assert.deepEqual(trials.trials.map((trial: { task: string }) => trial.task), DEFINITION.samples);
      assert.ok(trials.trials.every((trial: { answer: string; verdict: { passed: boolean } }) => trial.answer.includes("Within my scope") && trial.verdict.passed));
      assert.match(trials.trials[0].process, /write/);
      const ordinary = await studio.conversations.create("ordinary conversation");
      assert.equal((await fetch(`${base}/api/conversations/${ordinary.id}/forge/trials`)).status, 404);
      await studio.harness.commit(async (tx) => { (await tx.doc(ForgeDoc, conversation.id)).draftVersion = "a-new-draft"; }, BG);
      const previous = await fetch(`${base}/api/conversations/${forge.id}/forge/trials`).then((response) => response.json());
      assert.equal(previous.current, false, "old trial work is readable but cannot claim the revised draft passed");
      await studio.harness.commit(async (tx) => { (await tx.doc(ForgeDoc, conversation.id)).draftVersion = ready.draftVersion; }, BG);
    } finally { await gateway.close(); }

    const published = await studio.forge.publish(conversation, BG);
    assert.deepEqual(await studio.forge.publish(conversation, BG), published, "publishing again finds the same adoption");
    const roster = await studio.roster.list();
    // The roster holds what the user built beside the platform's own Strategy Researcher and Planner.
    assert.deepEqual(roster.filter((entry) => !PLATFORM.has(entry.id)).map((entry) => [entry.id, entry.version]), [[published.id, published.version]]);
    const after = await phase(studio, forge.id, "published");
    assert.equal(after.published?.id, published.id);
    assert.match(after.proposal?.review ?? "", /^art-/, "the verdicts are the adopted candidate's review receipt");

    // The published agent runs its exact instructions and only the capabilities it was given.
    const chat = await studio.conversations.create("精读", { agent: published.id });
    const agent = await (await studio.conversations.conversation(chat.id)).agent(BG);
    assert.match(agent.instructions ?? "", /You are 研报精读员[\s\S]*version [0-9a-f]{16}/);
    const tools = scopeOf(agent);
    assert.ok(tools.includes("resource_read") && tools.includes("plan_set") && !tools.includes("work_start") && !tools.includes("write"), tools.join(", "));

    // The copilot finds it and gives it a task.
    const { id } = await studio.conversations.create("copilot");
    await studio.conversations.send(id, "Please hand the reading to a specialist");
    const copilot = await studio.conversations.conversation(id);
    for (let tries = 0; tries < 400 && (await studio.harness.snapshot(WorkDoc, copilot.id, BG))?.units.u1?.status !== "done"; tries++) await delay(25);
    const unit = (await studio.harness.snapshot(WorkDoc, copilot.id, BG))!.units.u1!;
    assert.equal(unit.agent?.id, published.id);
    const unitAgent = await (await studio.harness.conversation(conversationId(unit.conversation)!, BG))!.agent(BG);
    assert.match(unitAgent.instructions ?? "", /You are 研报精读员[\s\S]*You are work unit u1/);
    assert.doesNotMatch(unitAgent.instructions ?? "", /Leave record ids out/, "the assembled handoff cannot override the specialist's exact-source contract");

    // The organization decides who may be handed work. A published agent joins under the Research Assistant, and its
    // unit acts as it; moved under Agent Builder, it is no longer one of the copilot's reports.
    const organization = await studio.engine.organization();
    assert.equal(organization.nodes.find((node) => node.id === published.id)?.parent, ROOT, "a published agent joins under the Research Assistant");
    assert.equal((await studio.harness.snapshot(BindingDoc, conversationId(unit.conversation)!, BG))?.node, published.id, "the unit acts as the agent it runs as");
    // Captured for learning, the unit says who did it, under which organization version, and what it was handed and
    // handed back as written; the host's facts show the reader's definition loaded for that turn.
    const harness = studio.harness;
    const record = await experience({ snapshot: harness.snapshot.bind(harness), snapshotAsOf: harness.snapshotAsOf.bind(harness), context: async (at, context) => (await harness.conversation(at, context))!.context(context) }, conversationId(unit.conversation)!, unit.title, BG);
    assert.deepEqual(record.agent, unit.agent);
    assert.equal(record.node, published.id);
    assert.equal(record.organization, organization.version);
    assert.deepEqual(record.brief, { objective: "Read the uploaded report." });
    assert.match(String(record.answer), /Read it\./);
    assert.equal(record.returned, undefined, "the agent above received the answer whole, so no shortened copy stands beside it");
    await studio.extensions.facts.flush();
    assert.equal((await studio.engine.workFactsOf(published.id, unit.agent!.version)).roots.loaded, 1);
    const moved = { ...organization.tree.nodes, [published.id]: { ...organization.tree.nodes[published.id]!, parent: BUILDER } };
    await studio.engine.editOrganization({ nodes: moved }, organization.version, "Move the reader under Agent Builder");
    const { id: other } = await studio.conversations.create("copilot again");
    await studio.conversations.send(other, "Please hand the reading to a specialist");
    await studio.harness.waitForIdle(BG);
    const again = await studio.conversations.conversation(other);
    assert.equal((await studio.harness.snapshot(WorkDoc, again.id, BG))?.units.u1, undefined, "an agent that does not report to the copilot is not offered or started");
    const found = (await again.context(BG)).messages.find((message) => message.role === "toolResult" && message.toolName === "agents_find");
    assert.match(JSON.stringify(found?.content ?? ""), /None of your authorized dispatchable agents/);

    // Improving it is another build of the same identity; the conversation on the first version keeps it.
    const second = await studio.conversations.createForge();
    const build = await studio.conversations.conversation(second.id);
    await studio.conversations.send(second.id, "Build a report reader agent");
    await studio.harness.waitForIdle(BG);
    await phase(studio, second.id, "brief");
    assert.equal((await studio.forge.confirmBrief(build, false, BG)).similar?.[0]?.id, published.id);
    await studio.forge.choose(build, `improve:${published.id}`, BG);
    await phase(studio, second.id, "review");
    await studio.forge.approve(build, BG);
    await phase(studio, second.id, "ready");
    await studio.harness.waitForIdle(BG);
    const first = (await studio.roster.list()).find((entry) => entry.id === published.id)!.playbook!;
    const improved = await studio.forge.publish(build, BG);
    assert.equal(improved.id, published.id);
    // The improvement changed only the working instructions: the definition stays, the Playbook has a new version.
    assert.equal(improved.version, published.version);
    const playbook = await studio.engine.assetHistory(playbookId(published.id));
    assert.deepEqual(playbook.versions.map((item) => item.parent), [first.version, null]);
    assert.notEqual(playbook.active, first.version);
    assert.match((await (await studio.conversations.conversation(chat.id)).agent(BG)).instructions ?? "", new RegExp(`version ${published.version.slice(0, 16)}`));
    assert.match((await studio.extensions.resolveAgent(published.id))!.instructions, /Quote one source sentence/);

    // Rolling back and retiring are decisions on the asset plane.
    await studio.engine.rollbackAsset(playbookId(published.id), first.version, "The quotes made answers too long");
    assert.doesNotMatch((await studio.extensions.resolveAgent(published.id))!.instructions, /Quote one source sentence/);
    await studio.engine.retireAsset(published.id, "Not needed now");
    assert.deepEqual((await studio.roster.list()).filter((entry) => !PLATFORM.has(entry.id)), []);
    assert.equal(await studio.extensions.resolveAgent(published.id), undefined);
  } finally {
    // The engine is shared by this file's tests: leave no adopted agent behind.
    for (const entry of await studio.roster.list()) if (!PLATFORM.has(entry.id)) await studio.engine.retireAsset(entry.id, "test cleanup");
    await studio.close();
  }
});

test("failed smoke rounds send the draft back with the judge's reasons, and three in a row stop the build", async () => {
  const events: string[] = [];
  const studio = await openStudio(fixture, scripts(() => false, events), "forge-fail");
  try {
    const forge = await studio.conversations.createForge();
    const conversation = await studio.conversations.conversation(forge.id);
    await studio.conversations.send(forge.id, "Build a report reader agent");
    await studio.harness.waitForIdle(BG);
    await studio.forge.confirmBrief(conversation, false, BG);
    for (let round = 1; round <= 3; round++) {
      await phase(studio, forge.id, "review");
      const started = await studio.forge.approve(conversation, BG);
      // A failed round returns the draft; Forge redrafts from the judge's reasons at once, back into review.
      let state: ForgeState | undefined;
      for (let tries = 0; tries < 600; tries++) {
        state = await studio.harness.snapshot(ForgeDoc, conversation.id, BG);
        if (state?.rounds.smoke === round && state.phase !== "smoke") break;
        await delay(25);
      }
      assert.equal(state?.rounds.smoke, round);
      // A repaired draft invalidates its latest authorization immediately. The failed attempt, rather than that
      // mutable draft, owns the verdicts and keeps them readable while the next revision is already being saved.
      const attempt = await studio.harness.commit((tx) => tx.task(started.currentSmoke! as TaskId), BG);
      const receipt = attempt?.state.status === "terminal" && attempt.state.outcome.status === "completed"
        ? attempt.state.outcome.result : (attempt?.state.status !== "terminal" ? (attempt?.state.checkpoint as { receipt?: unknown })?.receipt : undefined);
      assert.ok((receipt as ForgeState["smoke"])?.results.every((result) => !result.passed && /Invented page numbers/.test(result.reasons)));
      await studio.harness.waitForIdle(BG);
    }
    assert.ok(events.filter((text) => text.includes("did not pass")).length >= 2, "Forge heard each failure with its reasons");
    assert.match((await phase(studio, forge.id, "cancelled")).reason ?? "", /3 smoke rounds in a row failed/);
    await assert.rejects(studio.forge.publish(conversation, BG), /smoke test passed/);
  } finally {
    await studio.close();
  }
});

test("Agent Builder is told of agents already waiting for the user, so the user is not shown two of one member (finding 112's rule change)", async () => {
  const events: string[] = [];
  const studio = await openStudio(fixture, scripts(() => true, events), "forge-waiting");
  try {
    // A member learning proposed from the user's own words, waiting on the Agents page under another name.
    await studio.engine.proposeBuild({
      build_id: "build-waiting",
      asset_id: "agent-hypothesis-reader",
      asset: { kind: "agent", name: "Hypothesis reader", scope: "Turns broker reports into testable hypotheses", content: { capabilities: ["research"], card: { summary: "Turns broker reports into testable hypotheses.", tags: [] }, samples: ["a", "b"] } },
      record: { conversation: "9" },
      rationale: "Asked for by the user.",
      parent_version: null,
      playbook: "Read each broker report and list the hypotheses it makes that our data can test.",
      role: { owns: ["Turning broker reports into testable hypotheses"], notOwns: ["Running backtests"] },
    });
    const forge = await studio.conversations.createForge();
    const conversation = await studio.conversations.conversation(forge.id);
    await studio.conversations.send(forge.id, "Build a report reader agent");
    await studio.harness.waitForIdle(BG);
    await phase(studio, forge.id, "brief");
    await studio.forge.confirmBrief(conversation, false, BG);
    await studio.harness.waitForIdle(BG);
    const told = events.find((text) => text.includes("I confirmed the brief"));
    assert.match(told ?? "", /Agents already waiting for my decision on the Agents page: Hypothesis reader \(Turns broker reports into testable hypotheses\)\. If one of them is the agent this brief describes, say so/);
  } finally {
    await studio.close();
  }
});

test("a read-only agent may read the web without research's changes, and research already includes the web (Q-01)", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("unused")), "web-capability");
  try {
    const tools = (capabilities: Capability[]) => studio.extensions.agent({ capabilities }, "unit", false).flatMap((extension) => (extension.tools ?? []).map((tool) => tool.name));
    const reader = tools(["read_research", "web"]);
    assert.ok(reader.includes("web_search") && reader.includes("web_read") && reader.includes("resource_read"), reader.join(", "));
    assert.ok(!reader.includes("backtest_run") && !reader.includes("data_fetch") && !reader.includes("study_start"), "reading the web grants no research changes");
    assert.deepEqual(reader.filter((name) => !tools(["read_research"]).includes(name)).sort(), ["web_read", "web_search"], "it adds the web and nothing else");
    assert.ok(!tools(["read_research"]).includes("web_read"), "read-only research alone does not read the web");
    assert.equal(tools(["research", "web"]).filter((name) => name === "web_read").length, 1, "research and web together mount the web once");
    assert.match(checkDefinition({ ...DEFINITION, capabilities: ["read_research", "web"] }, []).capabilities.join(","), /^read_research,web$/);
  } finally { await studio.close(); }
});

test("a member the learning layer proposes chooses from the same capabilities an agent definition has", async () => {
  const propose = (await fixture.engine.client.catalog("learning")).find((tool) => tool.name === "member.propose");
  assert.ok(propose, "the learning catalog offers member.propose");
  const capabilities = ((propose.parameters.properties as Record<string, { items?: { enum?: string[] }; maxItems?: number }>).capabilities)!;
  assert.deepEqual([...capabilities.items!.enum!].sort(), [...CAPABILITIES].sort(), "one capability list on both sides of the engine boundary");
  assert.equal(capabilities.maxItems, CAPABILITIES.length);
});

test("Full-auto Forge drafts immediately from one prompt, auto-runs sandbox trials, self-repairs a failed trial round, and exposes live status on /api/forge/active", async () => {
  let judgeCalls = 0;
  const seenPrompts: string[] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (system.includes("You judge one sandbox test")) {
      judgeCalls += 1;
      // Fail the first draft's trials, pass once repaired.
      const pass = judgeCalls > 2;
      return call("record_verdict", { passed: pass, reasons: pass ? "Grounded and accurate." : "Missing explicit resource_read page rule." });
    }
    if (system.includes("This is a sandbox test run")) return say("Checked hypotheses on pp. 3-5.");
    if (system.includes("You are Forge")) {
      if (last.role === "user") seenPrompts.push(text);
      if (last.role === "user" && text.includes("did not pass")) {
        return call("forge_revise", {
          edits: [
            {
              oldText: "Keep the author's claims apart from your own reading.",
              newText: "Keep the author's claims apart from your own reading. Cite exact page numbers from resource_read only.",
            },
          ],
        });
      }
      if (last.role === "user") return call("forge_draft", { ...DEFINITION, name: "Auto Cost Auditor" });
      return say("Drafted and verifying in sandbox.");
    }
    return say("ok");
  });
  const studio = await openStudio(fixture, models, "forge-auto");
  const gateway = await startGateway(studio, { port: 0 });
  try {
    const api = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(`http://127.0.0.1:${gateway.port}${path}`, {
        method,
        headers: { "content-type": "application/json", "x-raqs-token": gateway.token },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: await response.json() as any };
    };
    const created = await api("POST", "/api/forge", {});
    assert.equal(created.status, 200);
    const id = created.body.id as string;
    const conversation = await studio.conversations.conversation(id);
    const initial = await studio.harness.snapshot(ForgeDoc, conversation.id, BG);
    assert.equal(initial?.phase, "draft");
    assert.equal(initial?.auto, true);

    // One natural prompt triggers draft -> smoke (fails) -> auto-repair -> smoke (passes) -> ready, with zero manual gates!
    await studio.conversations.send(id, "Build an Auto Cost Auditor that extracts testable hypotheses with page citations");
    const ready = await phase(studio, id, "ready");
    await studio.harness.waitForIdle(BG);

    assert.equal(ready.revisions?.length, 2, "auto-repaired once to 2 saved draft revisions");
    assert.match(ready.draft?.instructions ?? "", /Cite exact page numbers from resource_read only/);
    assert.ok(seenPrompts.some((p) => p.includes("did not pass")), "Forge received the failed trial feedback automatically");

    // Visible in /api/forge/active before adoption.
    const activeBefore = await api("GET", "/api/forge/active");
    assert.equal(activeBefore.status, 200);
    const listed = activeBefore.body.builds.find((b: { id: string }) => b.id === id);
    assert.ok(listed, "ready build appears in /api/forge/active");
    assert.equal(listed.phase, "ready");
    assert.equal(listed.passedCount, 2);

    // Direct hand edit with verify: true re-runs sandbox verification automatically back to ready!
    const begun = await api("POST", `/api/conversations/${id}/forge/edit`, { action: "begin", operation: "op-1", revision: ready.revision });
    assert.equal(begun.status, 200);
    const afterBegin = (await studio.harness.snapshot(ForgeDoc, conversation.id, BG))!;
    const saved = await api("POST", `/api/conversations/${id}/forge/edit`, {
      action: "save",
      operation: "op-2",
      editor: begun.body.operation.editor,
      revision: afterBegin.revision,
      verify: true,
      definition: { ...ready.draft, card: { ...ready.draft!.card, summary: "Edited summary verified automatically." } },
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.operation.editor, null, "verify: true releases editor lock and starts sandbox smoke");
    const reverified = await phase(studio, id, "ready");
    assert.equal(reverified.revisions?.length, 3);
    assert.equal(reverified.draft?.card.summary, "Edited summary verified automatically.");

    const adopted = await api("POST", `/api/conversations/${id}/forge/publish`, { revision: reverified.revision });
    assert.equal(adopted.status, 200);
    assert.ok((await studio.roster.list()).some((entry) => entry.id === adopted.body.id));
    const activeAfter = await api("GET", "/api/forge/active");
    assert.ok(!activeAfter.body.builds.some((b: { id: string }) => b.id === id), "adopted build leaves /api/forge/active");
  } finally {
    for (const entry of await studio.roster.list()) if (!PLATFORM.has(entry.id)) await studio.engine.retireAsset(entry.id, "test cleanup");
    await gateway.close();
    await studio.close();
  }
});

test("agents_find consumes authoritative dispatchableTargets and pre-filters ids before ranking", async () => {
  const seenCalls: { query: string; result: string }[] = [];
  const models = scriptedModels(({ last, text }) => {
    if (last.role === "user" && text.startsWith("FIND:")) return call("agents_find", { query: text.slice(5).trim() });
    if (last.role === "toolResult" && last.toolName === "agents_find") {
      seenCalls.push({ query: "", result: text });
      return say("Found checked.");
    }
    return say("Done.");
  });
  const studio = await openStudio(fixture, models, "agents-find-dispatchable-prefilter");
  const createdIds: string[] = [];
  try {
    const adoptAgent = async (id: string, name: string, summary: string, owns: string[], instructions: string) => {
      createdIds.push(id);
      const proposal = await studio.engine.proposeBuild({
        build_id: "build-dispatch-find",
        asset_id: id,
        asset: {
          kind: "agent",
          name,
          scope: summary,
          content: {
            capabilities: ["delegate", "read_research"],
            card: { summary, tags: ["fee", "ledger"] },
            samples: ["Audit fee ledger."],
          },
        },
        record: { note: "test agent for agents_find" },
        rationale: "test fixture",
        parent_version: null,
      });
      const review = await studio.engine.reviewProposal(proposal.proposal_id, { reviewer: "test", findings: [{ checked: "content" }], passed: true });
      await studio.engine.decideProposal(proposal.proposal_id, review, true);
      const pb = await studio.engine.proposeBuild({
        build_id: "build-dispatch-find",
        asset_id: playbookId(id),
        asset: { kind: "playbook", name, scope: `Working instructions of ${name}`, content: { instructions } },
        record: { note: "test playbook" },
        rationale: "test fixture",
        parent_version: null,
      });
      const pbReview = await studio.engine.reviewProposal(pb.proposal_id, { reviewer: "test", findings: [{ checked: "content" }], passed: true });
      await studio.engine.decideProposal(pb.proposal_id, pbReview, true);
      return { id, owns };
    };

    const lead = await adoptAgent(
      "agent-find-lead",
      "Quant Ops Lead",
      "Coordinates quant operations and desk reviews",
      ["Coordinate desk operations"],
      "Coordinate operations.",
    );
    const deep = await adoptAgent(
      "agent-find-deep",
      "Deep Clearing Auditor",
      "Handles clearinghouse derivatives settlement fee ledger reconciliation",
      ["Derivatives settlement fee ledger reconciliation"],
      "Reconcile derivatives settlement fee ledger entries.",
    );
    const grand = await adoptAgent(
      "agent-find-grand",
      "Grandchild Fee Checker",
      "Sub-level derivatives settlement fee ledger verifier",
      ["Grandchild derivatives settlement fee ledger verification"],
      "Verify derivatives settlement fee ledger footnotes.",
    );
    // 20 strong out-of-scope decoys under BUILDER that verbatim match the query and would fill an unfiltered top-20 cap.
    const decoyIds: string[] = [];
    for (let i = 1; i <= 20; i++) {
      const decoy = await adoptAgent(
        `agent-find-decoy-${String(i).padStart(2, "0")}`,
        `Derivatives Settlement Fee Ledger Decoy ${i}`,
        "Derivatives settlement fee ledger reconciliation derivatives settlement fee ledger reconciliation",
        ["Derivatives settlement fee ledger reconciliation"],
        "Derivatives settlement fee ledger reconciliation specialist.",
      );
      decoyIds.push(decoy.id);
    }

    const base = await studio.engine.organization();
    const nodes: Record<string, any> = {
      ...base.tree.nodes,
      [lead.id]: { parent: ROOT, role: { owns: lead.owns, notOwns: ["Direct execution"] }, mounts: [], excluded: [], connectors: [], mount_all: false, gate_reports: false },
      [deep.id]: { parent: lead.id, role: { owns: deep.owns, notOwns: ["Portfolio trading"] }, mounts: [], excluded: [], connectors: [], mount_all: false, gate_reports: false },
      [grand.id]: { parent: deep.id, role: { owns: grand.owns, notOwns: ["Portfolio trading"] }, mounts: [], excluded: [], connectors: [], mount_all: false, gate_reports: false },
    };
    for (const decoyId of decoyIds) {
      nodes[decoyId] = { parent: BUILDER, role: { owns: ["Derivatives settlement fee ledger reconciliation"], notOwns: ["Portfolio trading"] }, mounts: [], excluded: [], connectors: [], mount_all: false, gate_reports: false };
    }
    const org1 = await studio.engine.editOrganization({ nodes }, base.version, "Wire deep ungated chain and 20 out-of-scope decoys");

    // Spy on recallAssetResult to confirm authorized ids are pre-filtered (and `node` is never sent for agent recall).
    const observedWithin: ({ node?: string; ids?: readonly string[]; preview?: string } | undefined)[] = [];
    const origRecall = studio.engine.recallAssetResult.bind(studio.engine);
    studio.engine.recallAssetResult = async (text, kinds, limit, signal, within, quick) => {
      if (kinds.includes("agent")) observedWithin.push(within);
      return await origRecall(text, kinds, limit, signal, within, quick);
    };

    try {
      // 1. ROOT finds ungated deep specialist even with 20 strong out-of-scope hits in the database.
      const { id: rootConv } = await studio.conversations.create("root-find");
      await studio.conversations.send(rootConv, "FIND: derivatives settlement fee ledger reconciliation");
      await studio.harness.waitForIdle(BG);
      const rootHit1 = JSON.parse(seenCalls.at(-1)!.result) as { id: string }[];
      assert.ok(rootHit1.some((item) => item.id === deep.id), "ROOT finds ungated deep specialist despite 20 strong out-of-scope decoys");
      assert.ok(rootHit1.every((item) => !decoyIds.includes(item.id)), "no out-of-scope decoy leaks into ROOT agents_find");
      assert.equal(observedWithin.at(-1)?.node, undefined, "agent recall never sends `node` (which scopes skill mounts)");
      assert.ok(observedWithin.at(-1)?.ids?.includes(deep.id), "authorized deep specialist id is passed as pre-filter ids");

      // 2. When Lead enables gate_reports=true, ROOT can no longer discover the gated deep specialist.
      const org2 = await studio.engine.editOrganization(
        { nodes: { ...nodes, [lead.id]: { ...nodes[lead.id], gate_reports: true } } },
        org1.version,
        "Gate lead reports",
      );
      await studio.conversations.send(rootConv, "FIND: derivatives settlement fee ledger reconciliation");
      await studio.harness.waitForIdle(BG);
      const gatedRaw = seenCalls.at(-1)!.result;
      assert.doesNotMatch(gatedRaw, new RegExp(deep.id), "gated deep specialist is excluded from ROOT agents_find");
      assert.doesNotMatch(gatedRaw, new RegExp(grand.id), "gated grandchild is excluded from ROOT agents_find");

      // 3. Non-ROOT manager (Lead) still ONLY discovers its direct reports (deep), never grandchildren (grand) or decoys.
      await studio.engine.editOrganization({ nodes }, org2.version, "Ungate lead for non-root check");
      const { id: leadConv } = await studio.conversations.create("lead-find");
      const leadConversation = await studio.conversations.conversation(leadConv);
      await studio.harness.commit(async (tx) => {
        const binding = await tx.doc(BindingDoc, leadConversation.id);
        binding.node = lead.id;
        return undefined;
      }, BG);
      await studio.conversations.send(leadConv, "FIND: derivatives settlement fee ledger");
      await studio.harness.waitForIdle(BG);
      const leadHits = JSON.parse(seenCalls.at(-1)!.result) as { id: string }[];
      assert.deepEqual(leadHits.map((item) => item.id), [deep.id], "non-ROOT manager only finds its direct report, not grandchild or decoys");
      assert.deepEqual(observedWithin.at(-1)?.ids, [deep.id], "non-ROOT pre-filter ids contain only direct report");
    } finally {
      studio.engine.recallAssetResult = origRecall;
    }
  } finally {
    for (const id of createdIds) {
      await studio.engine.retireAsset(id, "test cleanup").catch(() => {});
      await studio.engine.retireAsset(playbookId(id), "test cleanup").catch(() => {});
    }
    await studio.close();
  }
});
