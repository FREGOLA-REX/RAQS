// A plugin build (platform design §210.4, §210.6): the Builder's second kind. Its draft is staged as one candidate
// without installing anything; its trials read the candidate's skills and plugin agents through the normal readers; and
// publication installs exactly what was tried.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai/utils/transcript";
import type { TaskId } from "@earendil-works/pi-durable";
import { ForgeDoc, type ForgeState } from "../src/agents/forge.ts";
import { conversationId } from "../src/agent/documents.ts";
import { startGateway } from "../src/http/server.ts";
import { pluginFiles } from "../src/agents/plugin-build.ts";
import { workResultRef } from "../src/shared/work-result.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine, zipped } from "./support.ts";

let fixture: Fixture;
before(async () => { fixture = await startEngine(); });
after(async () => { await fixture.close(); });

const SKILL = "Check each cost a backtest charges against what an A-share trade pays: stamp duty is 5 bps on sells from 2023-08-28 and 10 bps before; transfer fee 0.1 bp both sides; commission per the broker. Say which costs are missing.";
const AGENT = "Review the trading costs of the one saved backtest you are given: read its recorded settings and account, compare each with the a-share-costs skill, and give a one-line verdict with the result you read.";
const DRAFT = {
  name: "cost-checks",
  description: "Checks whether saved backtests charge realistic A-share trading costs",
  skills: [{ name: "a-share-costs", description: "What an A-share trade pays, for checking a backtest's cost settings", instructions: SKILL, samples: ["Check whether a backtest that charges 7 bps per side and no sell tax in 2024 covers A-share costs."] }],
  agents: [{ name: "cost-reviewer", description: "Reviews one saved backtest's trading costs against A-share charges", tools: ["Read", "Grep"], instructions: AGENT, samples: ["Review the trading costs of the saved backtest named in the workspace overview."] }],
};

const FEES = "date_from,side,stamp_bps,transfer_bps\n2008-09-19,sell,10,0.2\n2022-04-29,both,,0.1\n2023-08-28,sell,5,0.1\n";

test("a plugin build stages its draft as one candidate, tries each component through the normal readers, and installs exactly what passed", async () => {
  const seen = { forgeTools: [] as string[], skillRead: "", referenceRead: "", agentSystem: "", judged: [] as string[], errors: [] as string[] };
  // As a model's tool arguments arrive: plain JSON.
  const withReferences = (file: string) => JSON.parse(JSON.stringify({ ...DRAFT, skills: [{ ...DRAFT.skills[0]!, references: [{ name: "fee-schedule.csv", description: "The user's dated A-share fee schedule, by side", file }, { name: "glossary.md", description: "What each cost term in a review means", text: "- stamp duty: a tax on sells\n- transfer fee: a fee on both sides\n" }] }] }));
  const models = scriptedModels(({ messages, last, text, scope }) => {
    const system = getCurrentSystemPrompt(messages) ?? "";
    if (system.includes("You judge one sandbox test")) return (seen.judged.push(text), call("record_verdict", { passed: true, reasons: "Controlled trial read." }));
    if (system.includes("This is a sandbox test run")) {
      if (system.includes("A skill is mounted on you")) {
        if (last.role === "user") return call("skill_read", { skill: "skill-a-share-costs" });
        if (last.role === "toolResult" && last.toolName === "skill_read" && !seen.skillRead) return (seen.skillRead = text, call("skill_read", { skill: "skill-a-share-costs", part: "references/fee-schedule.csv" }));
        if (last.role === "toolResult" && last.toolName === "skill_read") return (seen.referenceRead = text, say("Following the a-share-costs skill and its fee schedule: the 2024 run misses the 5 bps sell tax."));
      }
      if (last.role === "user") seen.agentSystem = system;
      return say("Verdict: optimistic; no sell tax is charged.");
    }
    if (system.includes("here building a plugin")) {
      if (last.role === "user" && text === "Start plugin") return (seen.forgeTools = scope, call("forge_brief", { deliverable: "Cost checks for saved backtests", trigger: "When a backtest's costs are in question", inputs: "Saved backtests", audience: "The user", done_when: "Each cost is checked", out_of_scope: "Changing strategies" }));
      if (last.role === "user" && text.includes("Please draft the whole plugin")) return call("forge_plugin_draft", withReferences("library/missing.csv"));
      if (last.role === "toolResult" && last.toolName === "forge_plugin_draft" && last.isError) {
        seen.errors.push(text);
        return call("forge_plugin_draft", withReferences(seen.errors.length === 1 ? "../../library/withdrawn-fees.csv" : "../../library/fee-schedule.csv"));
      }
    }
    return say("Waiting for the next decision.");
  });
  const studio = await openStudio(fixture, models, "plugin-build"), gateway = await startGateway(studio, { port: 0 });
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${gateway.port}${path}`, { method, headers: { "content-type": "application/json", "x-raqs-token": gateway.token }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as any };
  };
  const phase = async (id: string, wanted: ForgeState["phase"]) => {
    const conversation = await studio.conversations.conversation(id);
    for (let tries = 0; tries < 400; tries++) {
      const state = await studio.harness.snapshot(ForgeDoc, conversation.id, BG);
      if (state?.phase === wanted) return state;
      await delay(25);
    }
    throw new Error(`The build did not reach ${wanted}: ${JSON.stringify(await studio.harness.snapshot(ForgeDoc, conversation.id, BG))}`);
  };
  try {
    assert.equal((await api("POST", "/api/forge", { kind: "plugin", register: "helper-x" })).status, 400);
    assert.equal((await api("POST", "/api/files/save", { path: "library/fee-schedule.csv", text: FEES })).status, 200);
    const owner = await studio.conversations.create("Withdrawn fee research");
    const memory = await studio.engine.saveMemory({ scope: "user", owner: "", kind: "preference", text: "I prefer fee examples that use 99 bps sell costs.", source: { conversation: "fixture" } });
    const retired = "date_from,side,stamp_bps\n2023-08-28,sell,99\n";
    const entry = await studio.harness.commit(tx => tx.appendEntry(conversationId(owner.id)!, {
      kind: "raqs.work-result", data: { unit: "u1", conversation: owner.id, status: "done", text: retired, memory_refs: [memory] },
    }), BG);
    const work = workResultRef(owner.id, "u1", Number(entry.id)), body = "library/withdrawn-fees.csv", sha = studio.files.store(retired);
    studio.files.put(body, sha);
    await studio.engine.syncOutputs(owner.id, null, [{
      key: "unit:u1", title: "Withdrawn fees", summary: "", body, body_digest: sha,
      attachments: [], source: { work }, evidence: [work], at: Date.now() / 1000,
    }], true);
    await studio.engine.forgetMemory(String(memory.id), [["user", ""]]);
    const opened = await api("POST", "/api/forge", { kind: "plugin" });
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    assert.equal(opened.body.title, "New plugin");
    const conversation = await studio.conversations.conversation(opened.body.id);
    await studio.conversations.send(opened.body.id, "Start plugin"); await studio.harness.waitForIdle(BG);
    assert.ok(seen.forgeTools.includes("forge_plugin_draft") && !seen.forgeTools.includes("forge_draft") && !seen.forgeTools.includes("forge_revise"), "a plugin build has its own draft tool and not the agent build's");
    await studio.forge.confirmBrief(conversation, false, BG);
    const reviewed = await phase(opened.body.id, "review");
    await studio.harness.waitForIdle(BG);
    assert.equal(reviewed.kind, "plugin");
    assert.equal(seen.errors.length, 2);
    assert.match(seen.errors[0]!, /library\/missing\.csv is not a readable text file in the user's workspace/);
    assert.match(seen.errors[1]!, /library\/withdrawn-fees\.csv is not a readable text file in the user's workspace/);
    const [schedule, glossary] = reviewed.plugin!.skills[0]!.references!;
    assert.equal(schedule!.text, FEES, "a workspace file goes in as it is now");
    assert.equal(schedule!.source?.path, "library/fee-schedule.csv", "named as the build's reader names it, recorded by its workspace path");
    assert.match(schedule!.source?.sha ?? "", /^[0-9a-f]{64}$/, "with the version it was");
    assert.equal(glossary!.source, undefined);
    assert.equal(reviewed.plugin?.name, "cost-checks");
    assert.ok(reviewed.candidate?.proposal && reviewed.candidate.revision === reviewed.draftRevision, "the saved revision has its staged candidate");
    assert.deepEqual((await api("GET", "/api/packages/plugins")).body.plugins, [], "nothing is installed by drafting");
    assert.equal((await studio.conversations.list()).find((item) => item.id === opened.body.id)?.title, "cost-checks");

    const started = await studio.forge.approve(conversation, BG);
    const ready = await phase(opened.body.id, "ready");
    for (let tries = 0; tries < 400; tries++) {
      if ((await studio.harness.commit((tx) => tx.task(started.currentSmoke! as TaskId), BG))?.state.status === "terminal") break;
      await delay(25);
    }
    assert.deepEqual(ready.smoke?.results.map((result) => [result.subject, result.passed]), [["cost-checks:cost-reviewer", true], ["skill a-share-costs", true]], "each component's sample is tried");
    assert.match(seen.skillRead, /stamp duty is 5 bps on sells from 2023-08-28/, "the skill trial reads the draft skill through skill_read, as installed");
    assert.match(seen.skillRead, /## Reference files[^]*references\/fee-schedule\.csv: The user's dated A-share fee schedule, by side/, "and is told what each reference file is for");
    assert.ok(seen.referenceRead.includes(JSON.stringify(FEES).slice(1, -1)), "and reads the reference file itself");
    assert.match(seen.agentSystem, /You are cost-checks:cost-reviewer, an agent in the user's organization[\s\S]*version /);
    assert.match(seen.agentSystem, /Review the trading costs of the one saved backtest/, "the plugin agent runs with its drafted instructions");
    assert.ok(seen.judged.some((prompt) => /What this trial must show: The skill under test is a-share-costs \(skill-a-share-costs\)/.test(prompt) && /read it with skill_read/.test(prompt) && prompt.includes(`The skill's text:\n${SKILL}`)), "the skill's judge checks it was read and followed, with its text");
    assert.deepEqual((await api("GET", "/api/packages/plugins")).body.plugins, [], "nor by trying it");

    assert.equal((await api("POST", "/api/files/save", { path: "library/fee-schedule.csv", text: `${FEES}2099-01-01,sell,1,0.1\n` })).status, 200);
    const [published, concurrent] = await Promise.all([studio.forge.publish(conversation, BG, ready.revision), studio.forge.publish(conversation, BG, ready.revision)]);
    assert.equal(published.id, "plugin-cost-checks");
    assert.deepEqual(concurrent, published, "one draft version has one installation receipt even for simultaneous requests");
    const releaseRef = `${published.id}@${published.version}`;
    const release = await api("GET", `/api/packages/plugins/${encodeURIComponent(releaseRef)}/download`);
    assert.equal(release.status, 200);
    assert.equal(release.body.ref, releaseRef);
    assert.equal(Buffer.from(release.body.data, "base64").subarray(0, 2).toString(), "PK");
    const skill = (await studio.engine.assetHistory("skill-a-share-costs")).versions.find((item) => item.active)!.asset.content as { references?: { path: string; text: string }[] };
    assert.deepEqual(skill.references?.map((item) => [item.path, item.text]), [["fee-schedule.csv", FEES], ["glossary.md", "- stamp duty: a tax on sells\n- transfer fee: a fee on both sides\n"]], "what was tried is installed, not the file as the user changed it since");
    const installed = (await api("GET", "/api/packages/plugins")).body.plugins;
    assert.deepEqual(installed.map((item: { id: string; agents: string[]; skills: string[] }) => [item.id, item.agents, item.skills]), [["plugin-cost-checks", ["agent-cost-checks-cost-reviewer"], ["skill-a-share-costs"]]]);
    const state = (await studio.harness.snapshot(ForgeDoc, conversation.id, BG))!;
    assert.equal(state.phase, "published");
    assert.deepEqual(await studio.forge.publish(conversation, BG), published, "publishing again returns the installation");
    assert.ok((await studio.engine.organizationNode("research-assistant")).reports.some((item) => item.id === "agent-cost-checks-cost-reviewer"), "its plugin agent is installed as a first-class report of the Research Assistant");
  } finally {
    await fetch(`http://127.0.0.1:${gateway.port}/api/packages/plugins/plugin-cost-checks`, { method: "DELETE", headers: { "x-raqs-token": gateway.token } }).catch(() => undefined);
    await fetch(`http://127.0.0.1:${gateway.port}/api/packages/plugins/plugin-old-kit`, { method: "DELETE", headers: { "x-raqs-token": gateway.token } }).catch(() => undefined);
    for (const entry of await studio.roster.list()) if (!["agent-strategy-researcher", "agent-planner"].includes(entry.id)) await studio.engine.retireAsset(entry.id, "cleanup").catch(() => undefined);
    await gateway.close();
    await studio.close();
  }
});

test("a change of an installed plugin starts from its own components, keeps its name and what it does not edit, says what it changes, and updates it in place (§210.4)", async () => {
  const seen = { errors: [] as string[], draft: undefined as unknown };
  const CHANGED = `${AGENT} State the commission minimum's effect on every order below CNY 25,000.`;
  const original = { ...DRAFT, agents: [{ ...DRAFT.agents[0]!, tools: ["Read", "Grep", "Bash"] }] };
  const models = scriptedModels(({ messages, last, text }) => {
    const system = getCurrentSystemPrompt(messages) ?? "";
    if (system.includes("You judge one sandbox test")) return call("record_verdict", { passed: true, reasons: "Controlled trial read." });
    if (system.includes("This is a sandbox test run")) {
      if (system.includes("A skill is mounted on you") && last.role === "user") return call("skill_read", { skill: "skill-a-share-costs" });
      return say("Verdict: flag; the minimum is not charged.");
    }
    if (system.includes("here building a plugin")) {
      if (last.role === "user" && text === "Start similar") return call("forge_brief", { deliverable: "Checks whether saved backtests charge realistic A-share trading costs", trigger: "When saved backtests' A-share trading costs are in question", inputs: "Saved backtests", audience: "The user", done_when: "Each cost is checked", out_of_scope: "Changing strategies" });
      if (last.role === "user" && text === "Start change") return call("forge_brief", { deliverable: "Cost checks that state the minimum's effect", trigger: "When a backtest's costs are in question", inputs: "Saved backtests", audience: "The user", done_when: "Each cost is checked", out_of_scope: "Changing strategies" });
      const change = { ...original, agents: [{ ...original.agents[0]!, instructions: CHANGED }] };
      if (last.role === "user" && text.includes("draft its new version")) return call("forge_plugin_draft", { ...change, name: "cost-checks-two" });
      if (last.role === "toolResult" && last.toolName === "forge_plugin_draft" && last.isError) {
        seen.errors.push(text);
        return text.includes("active component changed") ? say("The workspace changed. Reopen Modify before staging.") : call("forge_plugin_draft", change);
      }
    }
    return say("Waiting for the next decision.");
  });
  const studio = await openStudio(fixture, models, "plugin-change"), gateway = await startGateway(studio, { port: 0 });
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${gateway.port}${path}`, { method, headers: { "content-type": "application/json", "x-raqs-token": gateway.token }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as any };
  };
  const phase = async (id: string, wanted: ForgeState["phase"]) => {
    const conversation = await studio.conversations.conversation(id);
    for (let tries = 0; tries < 400; tries++) {
      const state = await studio.harness.snapshot(ForgeDoc, conversation.id, BG);
      if (state?.phase === wanted) return state;
      await delay(25);
    }
    throw new Error(`The build did not reach ${wanted}: ${JSON.stringify(await studio.harness.snapshot(ForgeDoc, conversation.id, BG))}`);
  };
  try {
    const legacy = await api("POST", "/api/packages/plugins", { filename: "old-kit.zip", data: zipped({ "plugin.json": JSON.stringify({ name: "Old Kit", skills: ["skills/old"] }), "skills/old/SKILL.md": "---\nname: Old checks\ndescription: Old cost checks for a run\n---\n\nCheck the old way, line by line, and say what is missing from the run's costs.\n" }) });
    assert.equal(legacy.status, 200, JSON.stringify(legacy.body));
    const refused = await api("POST", "/api/forge", { kind: "plugin", target: legacy.body.id });
    assert.equal(refused.status, 400);
    assert.match(JSON.stringify(refused.body), /RAQS's own format/);
    const installed = await api("POST", "/api/packages/plugins", { filename: "cost-checks.zip", data: zipped(pluginFiles(original)) });
    assert.equal(installed.status, 200, JSON.stringify(installed.body));
    const before = {
      plugin: (await studio.engine.assetHistory("plugin-cost-checks")).active,
      skill: (await studio.engine.assetHistory("skill-a-share-costs")).active,
      agent: (await studio.engine.assetHistory("agent-cost-checks-cost-reviewer")).active,
      playbook: (await studio.engine.assetHistory("playbook-agent-cost-checks-cost-reviewer")).active,
    };

    const opened = await api("POST", "/api/forge", { kind: "plugin", target: "plugin-cost-checks" });
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    assert.equal(opened.body.title, "Change cost-checks");
    const conversation = await studio.conversations.conversation(opened.body.id);
    const started = (await studio.harness.snapshot(ForgeDoc, conversation.id, BG))!;
    assert.equal(started.mode, "improve");
    assert.equal(started.pluginBase?.version, before.plugin);
    assert.deepEqual(started.pluginBase?.original.agents.map((item) => [item.name, item.instructions, item.samples]), [["cost-reviewer", AGENT, []]], "the installed components start the draft, without samples");
    assert.deepEqual(started.pluginBase?.paths, { "skill:a-share-costs": "skills/a-share-costs/SKILL.md", "agent:cost-reviewer": "agents/cost-reviewer.md" });

    await studio.conversations.send(opened.body.id, "Start change"); await studio.harness.waitForIdle(BG);
    await studio.forge.confirmBrief(conversation, false, BG);
    const reviewed = await phase(opened.body.id, "review");
    await studio.harness.waitForIdle(BG);
    assert.match(seen.errors.join("\n"), /a change of the plugin cost-checks keeps its name/);
    assert.ok(reviewed.candidate?.impact?.changed.some((item) => item.id === "agent-cost-checks-cost-reviewer"), "impact reports the changed plugin agent");
    assert.equal(reviewed.candidate?.parent, before.plugin);

    await studio.forge.approve(conversation, BG);
    await phase(opened.body.id, "ready");
    await studio.harness.waitForIdle(BG);
    const published = await studio.forge.publish(conversation, BG);
    assert.equal(published.id, "plugin-cost-checks");
    assert.notEqual((await studio.engine.assetHistory("plugin-cost-checks")).active, before.plugin, "the plugin has a new version");
    assert.equal((await studio.engine.assetHistory("skill-a-share-costs")).active, before.skill, "the skill it did not edit keeps its version");
    const playbook = await studio.engine.assetHistory("playbook-agent-cost-checks-cost-reviewer");
    assert.notEqual(playbook.active, before.playbook);
    assert.equal((playbook.versions.find((item) => item.active)!.asset.content as { instructions: string }).instructions, CHANGED, "the changed plugin agent's Playbook gets its new instructions");
    assert.equal((await api("GET", "/api/packages/plugins")).body.plugins.find((item: { id: string }) => item.id === "plugin-cost-checks").version, "1.1.0", "its version moves on");
    const active = await studio.engine.assetHistory("agent-cost-checks-cost-reviewer");
    const content = active.versions.find(item => item.active)?.asset.content;
    assert.deepEqual(content?.not_run_tools, ["Bash"], "the installed declaration is carried through an edit");
    assert.deepEqual(content?.capabilities, ["read_files", "read_research"], "the unsupported declaration gives no capability");

    // A new plugin build whose brief an installed plugin already covers is offered that plugin to change instead.
    const fresh = await api("POST", "/api/forge", { kind: "plugin" });
    const again = await studio.conversations.conversation(fresh.body.id);
    await studio.conversations.send(fresh.body.id, "Start similar"); await studio.harness.waitForIdle(BG);
    const similar = await studio.forge.confirmBrief(again, false, BG);
    assert.equal(similar.phase, "similar");
    assert.deepEqual(similar.similar?.map((item) => item.id), ["plugin-cost-checks"]);
    const chosen = await studio.forge.choose(again, "improve:plugin-cost-checks", BG);
    assert.equal(chosen.mode, "improve");
    assert.equal(chosen.pluginBase?.id, "plugin-cost-checks");
    assert.equal(chosen.pluginBase?.version, (await studio.engine.assetHistory("plugin-cost-checks")).active, "from the version installed now");

    const edit = await api("PUT", "/api/packages/skills/skill-a-share-costs", {
      name: original.skills[0]!.name, description: original.skills[0]!.description, version: before.skill,
      instructions: `${SKILL} Identify the settlement date when comparing the broker schedule.`,
    });
    assert.equal(edit.status, 200, JSON.stringify(edit.body));
    await studio.conversations.send(fresh.body.id, "Please draft its new version");
    await studio.harness.waitForIdle(BG);
    assert.match(seen.errors.join("\n"), /An active component changed since this build started/);
    assert.equal((await studio.harness.snapshot(ForgeDoc, again.id, BG))?.candidate, undefined);
    const changedBase = await studio.engine.pluginDraft("plugin-cost-checks");
    assert.equal(changedBase.version, chosen.pluginBase?.version);
    assert.notEqual(changedBase.component_basis, chosen.pluginBase?.componentBasis);
    assert.match(changedBase.skills[0]!.instructions, /Identify the settlement date/);
  } finally {
    await fetch(`http://127.0.0.1:${gateway.port}/api/packages/plugins/plugin-cost-checks`, { method: "DELETE", headers: { "x-raqs-token": gateway.token } }).catch(() => undefined);
    await fetch(`http://127.0.0.1:${gateway.port}/api/packages/plugins/plugin-old-kit`, { method: "DELETE", headers: { "x-raqs-token": gateway.token } }).catch(() => undefined);
    for (const entry of await studio.roster.list()) if (!["agent-strategy-researcher", "agent-planner"].includes(entry.id)) await studio.engine.retireAsset(entry.id, "cleanup").catch(() => undefined);
    await gateway.close();
    await studio.close();
  }
});

test("Full-auto plugin build drafts on Turn 1 and runs sandbox verification automatically to ready", async () => {
  const AUTO_DRAFT = { ...DRAFT, name: "auto-cost-pack", skills: [{ ...DRAFT.skills[0]!, name: "auto-cost-skill" }], agents: [{ ...DRAFT.agents[0]!, name: "auto-cost-reviewer" }] };
  const models = scriptedModels(({ messages, last }) => {
    const system = getCurrentSystemPrompt(messages) ?? "";
    if (system.includes("You judge one sandbox test")) return call("record_verdict", { passed: true, reasons: "Passed trial." });
    if (system.includes("This is a sandbox test run")) {
      if (system.includes("A skill is mounted on you") && last.role === "user") return call("skill_read", { skill: "skill-auto-cost-skill" });
      return say("Checked.");
    }
    if (system.includes("here building a plugin") && last.role === "user") return call("forge_plugin_draft", AUTO_DRAFT);
    return say("Done.");
  });
  const studio = await openStudio(fixture, models, "plugin-auto"), gateway = await startGateway(studio, { port: 0 });
  try {
    const res = await fetch(`http://127.0.0.1:${gateway.port}/api/forge`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-raqs-token": gateway.token },
      body: JSON.stringify({ kind: "plugin" }),
    });
    const opened = await res.json() as { id: string };
    await studio.conversations.send(opened.id, "Build an A-share cost check plugin with a skill and reviewer agent");
    const conv = await studio.conversations.conversation(opened.id);
    for (let tries = 0; tries < 400; tries++) {
      const state = await studio.harness.snapshot(ForgeDoc, conv.id, BG);
      if (state?.phase === "ready") break;
      await delay(25);
    }
    const ready = await studio.harness.snapshot(ForgeDoc, conv.id, BG);
    assert.equal(ready?.phase, "ready", "auto-started smoke trials and settled in ready with zero manual gates");
    const published = await studio.forge.publish(conv, BG);
    assert.equal(published.id, "plugin-auto-cost-pack");
    assert.ok(await studio.roster.resolve("auto-cost-pack:auto-cost-reviewer"));
  } finally {
    await fetch(`http://127.0.0.1:${gateway.port}/api/packages/plugins/plugin-cost-checks`, { method: "DELETE", headers: { "x-raqs-token": gateway.token } }).catch(() => undefined);
    await fetch(`http://127.0.0.1:${gateway.port}/api/packages/plugins/plugin-old-kit`, { method: "DELETE", headers: { "x-raqs-token": gateway.token } }).catch(() => undefined);
    for (const entry of await studio.roster.list()) if (!["agent-strategy-researcher", "agent-planner"].includes(entry.id)) await studio.engine.retireAsset(entry.id, "cleanup").catch(() => undefined);
    await gateway.close();
    await studio.close();
  }
});
