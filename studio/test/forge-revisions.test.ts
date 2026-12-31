import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai/utils/transcript";
import type { TaskId } from "@earendil-works/pi-durable";
import { defineExtension, defineTool, section, wrapTool } from "@earendil-works/pi-durable";
import { Type } from "@earendil-works/pi-ai";
import { ForgeDoc, type ForgeState, toolSurface } from "../src/agents/forge.ts";
import { INSTRUCTIONS_LIMIT, playbookAsset, playbookId, type AgentDefinition } from "../src/agents/roster.ts";
import { startGateway } from "../src/http/server.ts";
import { EngineError } from "../src/engine/client.ts";
import { TrialGrantsDoc } from "../src/connectors/grants.ts";
import { connectorVersion } from "../src/connectors/mcp.ts";
import type { StudioOptions } from "../src/studio.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine, zipped } from "./support.ts";

let fixture: Fixture;
before(async () => { fixture = await startEngine(); });
after(async () => { await fixture.close(); });

function gate() {
  let release!: () => void;
  return { promise: new Promise<void>((resolve) => { release = resolve; }), release: () => release() };
}

async function reached(promise: Promise<void>, name: string) {
  await Promise.race([promise, delay(10_000, undefined, { ref: false }).then(() => { throw new Error(`Did not reach ${name}`); })]);
}

// Two removable passages of an over-limit definition: cutting the first leaves it over, cutting both brings it within.
const CUT_ONE = ` CUT_ONE ${"a".repeat(200)}.`;
const CUT_TWO = ` CUT_TWO ${"b".repeat(400)}.`;
const overlong = (base: string) => {
  const filler = " Keep each evidence handle exact.".repeat(400).slice(0, INSTRUCTIONS_LIMIT + 400 - base.length - CUT_ONE.length - CUT_TWO.length);
  return `${base}${filler.trimEnd()}.${CUT_ONE}${CUT_TWO}`;
};

async function setup(name: string, options: Partial<StudioOptions> = {}) {
  const control: { definition: AgentDefinition; autoDraft: boolean; pass: boolean; judge?: ReturnType<typeof gate>; judging?: ReturnType<typeof gate>; errors: string[]; notes: string[]; trialWrites?: string; trialSkills?: string[]; mountsRemove?: string[]; reads: string[]; trials: string[]; judged: string[]; trialCall?: Parameters<typeof scriptedModels>[0] } = {
    definition: { name, role: { owns: ["Reading supplied labels"], notOwns: ["Trading"] }, instructions: "Read only the source actually supplied with the task. Quote its label exactly, distinguish missing evidence from a result, and make no unsupported market claim. ORIGINAL_METHOD.", capabilities: ["read_research"], card: { summary: `Reads supplied labels as ${name}`, tags: ["controlled"] }, samples: ["Return the label from this supplied text: alpha.", "Return the label from this supplied text: beta."] },
    autoDraft: true, pass: true, errors: [], notes: [], reads: [], trials: [], judged: [],
  };
  const models = scriptedModels(async (request) => {
    const { messages, last, text } = request;
    const system = getCurrentSystemPrompt(messages) ?? "";
    if (system.includes("You judge one sandbox test")) {
      control.judged.push(text);
      control.judging?.release();
      if (control.judge) await control.judge.promise;
      return call("record_verdict", { passed: control.pass, reasons: control.pass ? "Controlled original task and result read." : "Controlled failed result retained." });
    }
    if (system.includes("This is a sandbox test run")) {
      if (last.role === "user") control.trials.push(system);
      if (control.trialCall) return control.trialCall(request);
      if (control.trialSkills && last.role === "user") return call("skill_read", { skill: control.trialSkills[0]! });
      if (control.trialSkills && last.role === "toolResult" && last.toolName === "skill_read") {
        assert.ok(!last.isError, text);
        const ref = (last.details as { skill: string }).skill;
        control.reads.push(ref);
        const next = control.trialSkills[control.trialSkills.indexOf(ref.split("@")[0]!) + 1];
        return next ? call("skill_read", { skill: next }) : say("Read both original audit procedures.");
      }
      // A trial of a file-writing draft writes its note in the trial's own folder before answering.
      if (control.trialWrites && last.role === "user") return call("write", { path: "label-note.md", content: control.trialWrites });
      if (last.role === "toolResult" && last.toolName === "write") {
        if (last.isError) return say(`Refused: ${text}`);
        return call("read", { path: /"workspace_path":"([^"]+)"/.exec(text)![1]! });
      }
      if (last.role === "toolResult" && last.toolName === "read") return call("work_return", { main: "label-note.md" });
      if (last.role === "toolResult" && last.toolName === "work_return") return say(last.isError ? `Refused: ${text}` : "Wrote and returned the label note.");
      return say(`Controlled answer using the actual sample: ${text}`);
    }
    if (system.includes("You are Forge")) {
      if (last.role === "toolResult" && last.isError) control.errors.push(text);
      if (last.role === "user" && text === "Start builder") return call("forge_brief", { deliverable: `A labeled answer for ${name}`, trigger: "On supplied text", inputs: "Supplied original labels", audience: "The user", done_when: "The original label is read", out_of_scope: "Trading and missing-source inventions" });
      if (last.role === "user" && control.autoDraft && /please draft|revise the draft|improve the existing agent|Rewrite now/i.test(text)) return call("forge_draft", { ...control.definition, ...(control.mountsRemove ? { mounts_remove: control.mountsRemove } : {}) });
      if (last.role === "user" && text.startsWith("Revise once:")) return call("forge_revise", { edits: [{ oldText: "ORIGINAL_METHOD.", newText: "REVISED_METHOD." }], card: { summary: "Reads supplied labels, revised in place", tags: ["controlled"] } });
      if (last.role === "user" && text.startsWith("Revise twice:")) return call("forge_revise", { edits: [{ oldText: "the ", newText: "a " }] });
      if (last.role === "user" && text.startsWith("Overlong draft:")) return call("forge_draft", { ...control.definition, instructions: overlong(control.definition.instructions) });
      if (last.role === "user" && text.startsWith("Cut once:")) {
        control.notes.push(String(messages.filter((message) => message.role === "system").at(-1)?.content ?? ""));
        return call("forge_revise", { edits: [{ oldText: CUT_ONE, newText: "" }] });
      }
      if (last.role === "user" && text.startsWith("Cut again:")) return call("forge_revise", { edits: [{ oldText: CUT_TWO, newText: "" }] });
    }
    return say("The build is waiting for its next explicit decision.");
  });
  const rootName = `forge-${name.replaceAll(" ", "-")}`;
  let studio = await openStudio(fixture, models, rootName, options);
  let gateway = await startGateway(studio, { port: 0 });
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
    throw new Error(`Build did not reach ${wanted}: ${JSON.stringify(await studio.harness.snapshot(ForgeDoc, conversation.id, BG))}`);
  };
  const review = async (target?: string) => {
    const opened = await api("POST", "/api/forge", { title: name, ...(target ? { target } : {}) });
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    const id = opened.body.id as string;
    const conversation = await studio.conversations.conversation(id);
    await studio.conversations.send(id, "Start builder"); await studio.harness.waitForIdle(BG);
    const state = await studio.forge.confirmBrief(conversation, false, BG);
    if (state.phase === "similar") await studio.forge.choose(conversation, "new", BG);
    await phase(id, "review"); await studio.harness.waitForIdle(BG);
    return { id, conversation };
  };
  const ready = async (build: Awaited<ReturnType<typeof review>>) => {
    const started = await studio.forge.approve(build.conversation, BG), state = await phase(build.id, "ready");
    for (let tries = 0; tries < 400; tries++) {
      if ((await studio.harness.commit((tx) => tx.task(started.currentSmoke! as TaskId), BG))?.state.status === "terminal") break;
      await delay(25);
    }
    assert.equal((await studio.harness.commit((tx) => tx.task(started.currentSmoke! as TaskId), BG))?.state.status, "terminal");
    await studio.harness.waitForIdle(BG); return state;
  };
  const editPlaybook = async (identity: string, instructions: string) => {
    const target = playbookId(identity), parent = (await studio.engine.assetHistory(target)).active!;
    const proposed = await studio.engine.proposeBuild({ build_id: `build-independent-${randomUUID()}`, asset_id: target, asset: playbookAsset(control.definition.name, instructions), record: { source: "controlled independent revision" }, rationale: "An independently approved Playbook change", parent_version: parent });
    const reviewed = await studio.engine.reviewProposal(proposed.proposal_id, { reviewer: "independent controlled reviewer", findings: [{ passed: true, checked: "the proposed component" }], passed: true });
    await studio.engine.decideProposal(proposed.proposal_id, reviewed, true);
  };
  return { get studio() { return studio; }, api, phase, review, ready, editPlaybook, control,
    restart: async () => { await gateway.close(); await studio.close(); studio = await openStudio(fixture, models, rootName, { ...options, resume: false }); gateway = await startGateway(studio, { port: 0 }); },
    close: async () => { control.judge?.release(); await gateway.close(); await studio.close(); } };
}

test("Modify preserves direct and packaged Skills and refuses a changed packaged dependency", async () => {
  const f = await setup("Two source auditor");
  try {
    const created = await f.review();
    await f.ready(created);
    const { id } = await f.studio.forge.publish(created.conversation, BG);
    const plugin = await f.api("POST", "/api/packages/plugins", { filename: "forge-cost-basis.zip", data: zipped({
      ".claude-plugin/plugin.json": JSON.stringify({ name: "forge-cost-basis", version: "1.0.0" }),
      "skills/commission/SKILL.md": "---\nname: forge commission\ndescription: Audit the actual commission schedule\n---\n\nUse the recorded commission basis.\n",
    }) });
    assert.equal(plugin.status, 200, JSON.stringify(plugin.body));
    const direct = await f.api("POST", "/api/packages/skills", { filename: "audit-rules.md", data: Buffer.from("---\nname: forge evidence\ndescription: Audit the original measurement\n---\n\nRead the original measurement.\n").toString("base64") });
    assert.equal(direct.status, 200, JSON.stringify(direct.body));
    const packageId = plugin.body.id, skillId = direct.body.asset_id;
    const engine = f.studio.engine;
    const organization = await engine.organization();
    await engine.editOrganization({ nodes: { ...organization.tree.nodes, [id]: { ...organization.tree.nodes[id]!, mounts: [skillId, packageId] } } }, organization.version, "Use both cost audit sources");
    const before = await engine.organizationNode(id);
    assert.equal(before.mounts.length, 2);
    assert.deepEqual(before.mounts.find(card => card.id === skillId)?.sources, ["direct"]);
    assert.deepEqual(before.mounts.find(card => card.id !== skillId)?.sources, [`plugin:${packageId}`]);

    f.control.definition.instructions = f.control.definition.instructions.replace("ORIGINAL_METHOD.", "Updated audit method.");
    f.control.trialSkills = before.mounts.map(card => card.id);
    const modify = await f.review(id);
    const ready = await f.ready(modify);
    assert.deepEqual(new Set(f.control.reads), new Set(before.mounts.map(card => card.ref)));
    const concurrent = await engine.organization();
    const root = concurrent.tree.nodes["research-assistant"]!;
    await engine.editOrganization({ nodes: { ...concurrent.tree.nodes, "research-assistant": { ...root, routing: "An independent routing edit." } } }, concurrent.version, "Change a different node");
    const publish = () => f.api("POST", `/api/conversations/${modify.id}/forge/publish`, { revision: ready.revision });
    const [first, repeated] = await Promise.all([publish(), publish()]);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.deepEqual(first, repeated);
    assert.deepEqual((await engine.organizationNode(id)).mounts, before.mounts);

    const provided = before.mounts.find(card => card.id !== skillId)!;
    const changeSources = async (direct: string[]) => {
      const live = await engine.organization();
      await engine.editOrganization({ nodes: { ...live.tree.nodes, [id]: { ...live.tree.nodes[id]!, mounts: [...direct, packageId] } } }, live.version, "Change one Skill source");
      return (await engine.organizationNode(id)).mounts.filter(card => card.id === provided.id);
    };
    assert.deepEqual(await changeSources([skillId, provided.id]), [{ ...provided, sources: ["direct", `plugin:${packageId}`] }]);
    assert.deepEqual(await changeSources([skillId]), [provided]);

    f.control.definition.instructions += " Preserve qualifications.";
    const stale = await f.review(id);
    await f.ready(stale);
    const history = await engine.assetHistory(provided.id), old = history.versions.find(item => item.active)!;
    const proposal = await engine.proposeBuild({ build_id: "build-refresh-forge-cost", asset_id: provided.id, parent_version: old.version,
      asset: { ...old.asset, content: { instructions: "Apply the later commission schedule." } }, record: {}, rationale: "Adopt a different cost basis" });
    const receipt = await engine.reviewProposal(proposal.proposal_id, { reviewer: "controlled reviewer", passed: true, findings: [{ kind: "changed cost basis" }] });
    await engine.decideProposal(proposal.proposal_id, receipt, true);
    await assert.rejects(f.studio.forge.publish(stale.conversation, BG), error => error instanceof EngineError && error.code === "build_stale" && error.detail.includes(`skills.${provided.id}.ref`) && error.detail.includes(provided.ref));
    assert.equal((await f.phase(stale.id, "ready")).draft?.instructions, f.control.definition.instructions);

    f.control.mountsRemove = [skillId, packageId];
    const reconsider = await f.review(id);
    const reconsiderPath = `/api/conversations/${reconsider.id}/forge`;
    const removalDraft = await f.phase(reconsider.id, "review");
    const editor = await f.api("POST", `${reconsiderPath}/edit`, { action: "begin", operation: "reconsider-removal", revision: removalDraft.revision });
    assert.equal(editor.status, 200, JSON.stringify(editor.body));
    const state = editor.body.state as ForgeState;
    const undo = await f.api("POST", `${reconsiderPath}/edit`, { action: "save", operation: "undo-removal", editor: state.editor, revision: state.revision, definition: state.draft, mounts_remove: [] });
    assert.equal(undo.status, 200, JSON.stringify(undo.body));
    assert.equal(undo.body.state.mounts_remove, undefined);
    f.control.trialSkills = [skillId, provided.id];
    f.control.reads = [];
    const release = await f.api("POST", `${reconsiderPath}/edit`, { action: "release", operation: "reconsider-done", editor: state.editor, revision: undo.body.state.revision });
    assert.equal(release.status, 200, JSON.stringify(release.body));
    await f.ready(reconsider);
    assert.deepEqual(new Set(f.control.reads), new Set((await engine.organizationNode(id)).mounts.map(card => card.ref)));

    f.control.mountsRemove = [packageId];
    f.control.trialSkills = [skillId];
    f.control.reads = [];
    const detach = await f.review(id);
    const detached = await f.ready(detach);
    assert.deepEqual(detached.mounts_remove, [packageId]);
    assert.deepEqual(new Set(f.control.reads), new Set([before.mounts.find(card => card.id === skillId)!.ref]));
    assert.equal((await engine.organizationNode(id)).mounts.length, 2, "drafting and trying the removal leave live use alone");
    const adopted = await f.api("POST", `/api/conversations/${detach.id}/forge/publish`, { revision: detached.revision });
    assert.equal(adopted.status, 200, JSON.stringify(adopted.body));
    assert.deepEqual((await engine.organizationNode(id)).mounts, before.mounts.filter(card => card.id === skillId));
    assert.equal((await engine.assetHistory(packageId)).active?.length, 64);
  } finally { await f.close(); }
});

test("ready revisions invalidate prior authorization while saved drafts and completed attempts remain independently readable", async () => {
  const f = await setup("Revision reader");
  try {
    const build = await f.review(), first = await f.ready(build);
    const attempts = (await f.api("GET", `/api/conversations/${build.id}/forge/attempts`)).body.attempts;
    assert.equal(attempts.length, 1);
    const original = attempts[0];
    assert.deepEqual(original.input.definition.samples, f.control.definition.samples);
    f.control.definition = { ...f.control.definition, instructions: f.control.definition.instructions+" REVISED_METHOD.", samples: ["Read revised source: gamma.", "Read revised source: delta."] };
    const changed = await f.api("POST", `/api/conversations/${build.id}/forge/changes`, { revision: first.revision, feedback: "Use the revised source tasks" });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    const second = await f.phase(build.id, "review");
    assert.notEqual(second.draftVersion, first.draftVersion); assert.equal(second.smoke, undefined);
    await assert.rejects(f.studio.forge.publish(build.conversation, BG), /smoke test passed/);
    const previous = (await f.api("GET", `/api/conversations/${build.id}/forge/trials?attempt=${original.id}`)).body;
    assert.equal(previous.current, false); assert.deepEqual(previous.trials.map((row: any) => row.task), original.input.definition.samples);
    assert.ok(previous.trials.every((row: any) => row.verdict.passed));
    const saved = (await f.api("GET", `/api/conversations/${build.id}/forge/revisions?entry=${first.revisions![0]!.entry}`)).body.revision;
    assert.match(saved.definition.instructions, /ORIGINAL_METHOD/); assert.doesNotMatch(saved.definition.instructions, /REVISED_METHOD/);
    const other = await f.studio.conversations.createForge();
    assert.equal((await f.api("GET", `/api/conversations/${other.id}/forge/trials?attempt=${original.id}`)).status, 404);
    assert.equal((await f.api("GET", `/api/conversations/${other.id}/forge/revisions?entry=${first.revisions![0]!.entry}`)).status, 404);
    await f.ready(build);
    const history = (await f.api("GET", `/api/conversations/${build.id}/forge/attempts`)).body.attempts;
    assert.equal(history.length, 2); assert.deepEqual(history[1].input, original.input);
    assert.deepEqual(history[1].state.outcome.result, original.state.outcome.result);
  } finally { await f.close(); }
});

test("a model write that crossed a newer user change cannot overwrite the saved draft", async () => {
  const f = await setup("Fenced writer");
  const entered = gate(), release = gate();
  try {
    const build = await f.review();
    const before = await f.phase(build.id, "review");
    const mounts = f.studio.roster.mounts.bind(f.studio.roster);
    f.studio.roster.mounts = async (...args) => { entered.release(); await release.promise; return mounts(...args); };
    f.control.definition = { ...f.control.definition, instructions: f.control.definition.instructions+" STALE_WRITER." };
    await f.studio.conversations.send(build.id, "Rewrite now");
    await reached(entered.promise, "the actual draft save");
    f.control.autoDraft = false;
    await f.studio.forge.requestChanges(build.conversation, "A newer user requirement owns this revision", BG);
    release.release(); await f.studio.harness.waitForIdle(BG);
    const after = await f.phase(build.id, "draft");
    assert.equal(after.draftVersion, before.draftVersion); assert.equal(after.revisions!.length, before.revisions!.length);
    assert.doesNotMatch(after.draft!.instructions, /STALE_WRITER/); assert.match(after.feedback!, /newer user requirement/);
    const rejected = (await build.conversation.context(BG)).messages.filter((message) => message.role === "toolResult" && message.toolName === "forge_draft" && message.isError);
    assert.match(JSON.stringify(rejected), /build changed since this operation began/);
  } finally { release.release(); await f.close(); }
});

test("cancelling a running attempt cannot be reversed by a late passing judge", async () => {
  const f = await setup("Cancelled trial");
  try {
    const build = await f.review();
    f.control.judging = gate(); f.control.judge = gate();
    await f.studio.forge.approve(build.conversation, BG);
    await reached(f.control.judging.promise, "the actual trial judge");
    const cancelling = f.studio.forge.cancel(build.conversation, BG);
    void cancelling.catch(() => {});
    // Deliberately let this fake provider finish late, after cancellation is committed. Do not wait for abort
    // completion before releasing the provider that abort is waiting to settle.
    await f.phase(build.id, "cancelled");
    f.control.judge.release(); await cancelling; await f.studio.harness.waitForIdle(BG);
    const cancelled = await f.phase(build.id, "cancelled");
    assert.equal(cancelled.smoke, undefined);
    await assert.rejects(f.studio.forge.publish(build.conversation, BG), /smoke test passed/);
    const history = (await f.api("GET", `/api/conversations/${build.id}/forge/attempts`)).body.attempts;
    assert.equal(history[0].state.status, "terminal"); assert.equal(history[0].state.outcome.status, "aborted");
  } finally { await f.close(); }
});

test("explicit Modify captures the original composite base and requires an explicit rebase after an independent Playbook edit", async () => {
  const f = await setup("Modify base reader");
  try {
    const initial = await f.review(); await f.ready(initial);
    const published = await f.studio.forge.publish(initial.conversation, BG);
    f.control.definition = { ...f.control.definition, instructions: f.control.definition.instructions+" BUILDER_CHANGE." };
    const build = await f.review(published.id), ready = await f.ready(build);
    assert.equal(ready.mode, "improve"); assert.equal(ready.target, published.id);
    const old = (await f.studio.engine.assetHistory(playbookId(published.id))).active!;
    const external = ready.original!.instructions+" INDEPENDENT_USER_CHANGE.";
    await f.editPlaybook(published.id, external);
    await assert.rejects(f.studio.forge.publish(build.conversation, BG), /target base changed/);
    assert.equal((await f.phase(build.id, "ready")).targetBasis!.playbook, old);
    f.control.definition = { ...f.control.definition, instructions: external+" BUILDER_CHANGE." };
    await f.studio.forge.rebase(build.conversation, BG);
    const rebased = await f.phase(build.id, "review"); assert.equal(rebased.original!.instructions, external);
    await f.ready(build); await f.studio.forge.publish(build.conversation, BG);
    assert.match((await f.studio.roster.resolve(published.id))!.definition.instructions, /INDEPENDENT_USER_CHANGE/);
  } finally { await f.close(); }
});

test("publication acknowledgement loss is recovered from its exact adoption while independent later edits survive", async () => {
  const f = await setup("Idempotent publisher");
  const originalPublish = f.studio.engine.publishBuild;
  try {
    const build = await f.review(); await f.ready(build);
    const publish = f.studio.engine.publishBuild.bind(f.studio.engine);
    let lost = true, identity = "";
    f.studio.engine.publishBuild = async (request) => { const result = await publish(request); identity = result.asset_id; if (lost) { lost = false; throw new Error("controlled lost acknowledgement"); } return result; };
    await assert.rejects(f.studio.forge.publish(build.conversation, BG), /lost acknowledgement/);
    await assert.rejects(f.studio.forge.requestChanges(build.conversation, "Do not race publication", BG), /Publication is settling/);
    await assert.rejects(f.studio.forge.cancel(build.conversation, BG), /Publication is settling/);
    const external = f.control.definition.instructions+" LATER_USER_EDIT.";
    await f.editPlaybook(identity, external);
    const result = await f.studio.forge.publish(build.conversation, BG);
    assert.equal(result.id, identity); assert.match((await f.studio.roster.resolve(identity))!.definition.instructions, /LATER_USER_EDIT/);
    assert.equal((await f.phase(build.id, "published")).publication, undefined);
  } finally { f.studio.engine.publishBuild = originalPublish; await f.close(); }
});

test("stale card actions and a changed effective model cannot authorize publication", async () => {
  const f = await setup("Configuration reader");
  try {
    const build = await f.review(), ready = await f.ready(build);
    const stale = await f.api("POST", `/api/conversations/${build.id}/forge/publish`, { revision: ready.revision!-1 });
    assert.notEqual(stale.status, 200); assert.match(JSON.stringify(stale.body), /build changed/);
    const missing = await f.api("POST", `/api/conversations/${build.id}/forge/publish`, {});
    assert.equal(missing.status, 400);
    f.studio.settings.setModel({ provider: "faux", modelId: "faux-1", thinking: "high" }, "main");
    await assert.rejects(f.studio.forge.publish(build.conversation, BG), /effective trial configuration changed/);
    assert.equal((await f.phase(build.id, "ready")).publication, undefined);
  } finally { await f.close(); }
});

test("a definitive engine refusal releases the publication claim so the retained draft can be revised", async () => {
  const f = await setup("Refused publisher");
  const originalPublish = f.studio.engine.publishBuild;
  try {
    const build = await f.review(); await f.ready(build);
    f.studio.engine.publishBuild = async () => { throw new EngineError("organization_shape", "Controlled rejected binding", 422); };
    await assert.rejects(f.studio.forge.publish(build.conversation, BG), /Controlled rejected binding/);
    assert.equal((await f.phase(build.id, "ready")).publication, undefined);
    f.control.autoDraft = false;
    await f.studio.forge.requestChanges(build.conversation, "Keep the saved draft while resolving the binding", BG);
    assert.ok((await f.phase(build.id, "draft")).draft);
  } finally { f.studio.engine.publishBuild = originalPublish; await f.close(); }
});

test("manual saves share draft validation, distinguish empty mounts and restore as a new untested revision", async () => {
  const f = await setup("Manual revision reader");
  try {
    const build = await f.review(), first = await f.ready(build);
    const path = `/api/conversations/${build.id}/forge`;
    const oldAttempt = (await f.api("GET", `${path}/attempts`)).body.attempts[0];
    const method = await f.studio.engine.installAsset("skill-manual-reader", { kind: "skill", name: "Manual reader method", scope: "Read a supplied label", content: { instructions: "Read the original label and quote it exactly." } }, null, "Controlled method for editor selection");
    const begin = await f.api("POST", `${path}/edit`, { action: "begin", operation: "editor-one", revision: first.revision });
    assert.equal(begin.status, 200, JSON.stringify(begin.body));
    let state = begin.body.state as ForgeState;
    assert.equal(state.smoke, undefined); assert.equal(state.currentSmoke, undefined);
    const definition = { ...state.draft!, instructions: state.draft!.instructions+" USER_METHOD.", model: { provider: "faux", modelId: "faux-1", thinking: "low" } };
    const saved = await f.api("POST", `${path}/edit`, { action: "save", operation: "save-one", editor: state.editor, revision: state.revision, definition, mounts: ["skill-manual-reader"] });
    assert.equal(saved.status, 200, JSON.stringify(saved.body)); state = saved.body.state;
    assert.equal(state.draft!.model!.thinking, "low"); assert.equal(state.mounts![0]!.ref, `skill-manual-reader@${method.version}`);
    const rejected = await f.api("POST", `${path}/approve`, { revision: state.revision });
    assert.equal(rejected.status, 400); assert.match(JSON.stringify(rejected.body), /user owns/);
    assert.equal((await f.api("POST", `${path}/changes`, { revision: state.revision, feedback: "AI rewrite during user edit" })).status, 400);
    assert.equal((await f.api("POST", `${path}/publish`, { revision: state.revision })).status, 400);
    const { model: _model, ...withoutModel } = state.draft!;
    const preserved = await f.api("POST", `${path}/edit`, { action: "save", operation: "save-two", editor: state.editor, revision: state.revision, definition: withoutModel });
    assert.equal(preserved.status, 200); state = preserved.body.state;
    assert.equal(state.draft!.model, undefined); assert.equal(state.mounts!.length, 1);
    const cleared = await f.api("POST", `${path}/edit`, { action: "save", operation: "save-three", editor: state.editor, revision: state.revision, definition: state.draft, mounts: [] });
    assert.equal(cleared.status, 200); state = cleared.body.state; assert.deepEqual(state.mounts, []);
    const restored = await f.api("POST", `${path}/edit`, { action: "restore", operation: "restore-original", editor: state.editor, revision: state.revision, entry: first.revisions![0]!.entry });
    assert.equal(restored.status, 200, JSON.stringify(restored.body)); state = restored.body.state;
    assert.equal(state.draftVersion, first.draftVersion); assert.notEqual(state.draftRevision, first.draftRevision); assert.equal(state.smoke, undefined);
    const release = await f.api("POST", `${path}/edit`, { action: "release", operation: "release-one", editor: state.editor, revision: state.revision });
    assert.equal(release.status, 200); assert.equal(release.body.state.editor, undefined);
    await f.studio.harness.waitForIdle(BG);
    assert.equal((await f.phase(build.id, "review")).draftVersion, first.draftVersion);
    const history = (await f.api("GET", `${path}/attempts`)).body.attempts;
    assert.deepEqual(history[0], oldAttempt);
    const next = await f.ready(build); assert.notEqual(next.currentSmoke, oldAttempt.id);
  } finally { await f.close(); }
});

test("editor takeover and concurrent saves fence writers, and acknowledged operations survive restart and later edits", async () => {
  const f = await setup("Recoverable user editor");
  try {
    const build = await f.review(), path = `/api/conversations/${build.id}/forge`;
    const first = await f.phase(build.id, "review");
    const one = (await f.api("POST", `${path}/edit`, { action: "begin", operation: "editor-a", revision: first.revision })).body.state;
    const refused = await f.api("POST", `${path}/edit`, { action: "begin", operation: "editor-b", revision: one.revision });
    assert.equal(refused.status, 400); assert.match(JSON.stringify(refused.body), /explicitly take over/);
    const two = (await f.api("POST", `${path}/edit`, { action: "begin", operation: "editor-b", takeover: true, revision: one.revision })).body.state;
    const obsolete = await f.api("POST", `${path}/edit`, { action: "save", operation: "obsolete-save", editor: "editor-a", revision: two.revision, definition: two.draft });
    assert.equal(obsolete.status, 400); assert.match(JSON.stringify(obsolete.body), /no longer owns/);
    const requests = ["LEFT", "RIGHT"].map(label => ({ action: "save", operation: `save-${label}`, editor: "editor-b", revision: two.revision, definition: { ...two.draft, instructions: two.draft.instructions+` ${label}.` } }));
    const results = await Promise.all(requests.map(request => f.api("POST", `${path}/edit`, request)));
    assert.deepEqual(results.map(result => result.status).sort(), [200, 400]);
    const winner = results.findIndex(result => result.status === 200), acknowledged = results[winner]!.body.operation;
    const state = results[winner]!.body.state as ForgeState;
    const later = await f.api("POST", `${path}/edit`, { action: "save", operation: "later-save", editor: state.editor, revision: state.revision, definition: { ...state.draft!, instructions: state.draft!.instructions+" LATER_SAVED_INPUT." } });
    assert.equal(later.status, 200);
    await f.restart();
    const retry = await f.api("POST", `${path}/edit`, requests[winner]);
    assert.equal(retry.status, 200); assert.deepEqual(retry.body.operation, acknowledged);
    assert.equal(retry.body.state.draftVersion, later.body.state.draftVersion); assert.match(retry.body.state.draft.instructions, /LATER_SAVED_INPUT/);
    const read = await f.api("GET", `${path}/edits?operation=${requests[winner]!.operation}`);
    assert.deepEqual(read.body.operation, acknowledged);
    const changed = await f.api("POST", `${path}/edit`, { ...requests[winner], definition: { ...state.draft!, instructions: state.draft!.instructions+" DIFFERENT_RETRY." } });
    assert.equal(changed.status, 400); assert.match(JSON.stringify(changed.body), /different inputs/);
    const invalid = await f.api("POST", `${path}/edit`, { action: "save", operation: "invalid-input", editor: "editor-b", revision: later.body.state.revision, definition: { ...state.draft!, role: { owns: ["  "], notOwns: ["Trading"] } } });
    assert.equal(invalid.status, 400); assert.match(JSON.stringify(invalid.body), /role.owns/);
    const after = (await f.api("GET", path)).body; assert.equal(after.draftVersion, later.body.state.draftVersion); assert.equal(after.editor, "editor-b");
    const other = await f.studio.conversations.createForge();
    assert.equal((await f.api("GET", `/api/conversations/${other.id}/forge/edits?operation=${acknowledged.id}`)).status, 400);
    const cancelled = await f.api("POST", `${path}/cancel`, { revision: after.revision }); assert.equal(cancelled.status, 200);
    const current = (await f.api("GET", path)).body; assert.equal(current.editor, undefined);
    const reopened = await f.api("POST", `${path}/edit`, { action: "begin", operation: "editor-recovered", revision: current.revision });
    assert.equal(reopened.status, 200); assert.equal(reopened.body.state.draftVersion, after.draftVersion);
  } finally { await f.close(); }
});

test("manual takeover interrupts its captured generation and prevents both stale and new AI writes while held", async () => {
  const f = await setup("User takes draft ownership"), entered = gate(), release = gate();
  try {
    const build = await f.review(), first = await f.phase(build.id, "review"), path = `/api/conversations/${build.id}/forge`;
    const mounts = f.studio.roster.mounts.bind(f.studio.roster);
    f.studio.roster.mounts = async (...args) => { entered.release(); await release.promise; return mounts(...args); };
    f.control.definition = { ...f.control.definition, instructions: f.control.definition.instructions+" STALE_MODEL_WRITE." };
    await f.studio.conversations.send(build.id, "Rewrite now"); await reached(entered.promise, "the AI save before user takeover");
    const taking = f.api("POST", `${path}/edit`, { action: "begin", operation: "user-takeover", revision: first.revision });
    await f.phase(build.id, "draft"); release.release();
    const taken = await taking; assert.equal(taken.status, 200, JSON.stringify(taken.body)); assert.ok(taken.body.operation.interrupted.length);
    f.studio.roster.mounts = mounts;
    await f.studio.harness.waitForIdle(BG);
    assert.equal((await f.phase(build.id, "draft")).draftVersion, first.draftVersion);
    await f.studio.conversations.send(build.id, "Rewrite now"); await f.studio.harness.waitForIdle(BG);
    const calls = (await build.conversation.context(BG)).messages.filter(message => message.role === "toolResult" && message.toolName === "forge_draft" && message.isError);
    assert.match(JSON.stringify(calls), /user owns this draft editor/);
    const after = await f.phase(build.id, "draft"); assert.equal(after.draftVersion, first.draftVersion); assert.equal(after.editor, "user-takeover");
  } finally { release.release(); await f.close(); }
});

test("restoring a saved revision cannot borrow another build or silently update its pinned Skill", async () => {
  const f = await setup("Restore exact selection");
  try {
    const build = await f.review(), path = `/api/conversations/${build.id}/forge`, first = await f.phase(build.id, "review");
    const skill = { kind: "skill", name: "Restored selection", scope: "Read original labels", content: { instructions: "Read the first original label." } };
    const installed = await f.studio.engine.installAsset("skill-restored-selection", skill, null, "Controlled original dependency");
    let state = (await f.api("POST", `${path}/edit`, { action: "begin", operation: "restore-editor", revision: first.revision })).body.state;
    const saved = await f.api("POST", `${path}/edit`, { action: "save", operation: "restore-source-save", editor: state.editor, revision: state.revision, definition: state.draft, mounts: ["skill-restored-selection"] });
    assert.equal(saved.status, 200); state = saved.body.state;
    await f.studio.engine.installAsset("skill-restored-selection", { ...skill, content: { instructions: "Read a different original label after the saved revision." } }, installed.version as string, "Independent controlled dependency update");
    const drift = await f.api("POST", `${path}/edit`, { action: "restore", operation: "drifted-restore", editor: state.editor, revision: state.revision, entry: saved.body.operation.saved.entry });
    assert.equal(drift.status, 400); assert.match(JSON.stringify(drift.body), /restored Skill or Plugin version/);
    assert.equal((await f.api("GET", path)).body.draftVersion, state.draftVersion);
    const other = await f.review(), otherState = await f.phase(other.id, "review");
    const foreign = await f.api("POST", `${path}/edit`, { action: "restore", operation: "foreign-restore", editor: state.editor, revision: state.revision, entry: otherState.revisions![0]!.entry });
    assert.equal(foreign.status, 400); assert.match(JSON.stringify(foreign.body), /from this build/);
  } finally { await f.close(); }
});

test("taking the editor during a running trial retains the old aborted attempt and cannot revive its late pass", async () => {
  const f = await setup("Edit running trial");
  try {
    const build = await f.review(); f.control.judging = gate(); f.control.judge = gate();
    await f.studio.forge.approve(build.conversation, BG); await reached(f.control.judging.promise, "the trial before editing");
    const path = `/api/conversations/${build.id}/forge`, before = (await f.api("GET", path)).body;
    const taking = f.api("POST", `${path}/edit`, { action: "begin", operation: "trial-editor", revision: before.revision });
    await f.phase(build.id, "draft"); f.control.judge.release();
    assert.equal((await taking).status, 200); await f.studio.harness.waitForIdle(BG);
    const state = (await f.api("GET", path)).body; assert.equal(state.editor, "trial-editor"); assert.equal(state.smoke, undefined); assert.equal(state.currentSmoke, undefined);
    const attempt = (await f.api("GET", `${path}/attempts`)).body.attempts[0]; assert.equal(attempt.state.status, "terminal"); assert.equal(attempt.state.outcome.status, "aborted");
  } finally { await f.close(); }
});

test("restoring content after an explicit Modify rebase keeps the current base and never touches the live target", async () => {
  const f = await setup("Restore current Modify base");
  try {
    const initial = await f.review(); await f.ready(initial);
    const published = await f.studio.forge.publish(initial.conversation, BG);
    f.control.definition = { ...f.control.definition, instructions: f.control.definition.instructions+" EARLIER_LOCAL_DRAFT." };
    const build = await f.review(published.id), first = await f.phase(build.id, "review"), path = `/api/conversations/${build.id}/forge`;
    const external = first.original!.instructions+" CURRENT_INDEPENDENT_COMPONENT.";
    await f.editPlaybook(published.id, external); f.control.autoDraft = false;
    await f.studio.forge.rebase(build.conversation, BG); await f.studio.harness.waitForIdle(BG);
    const rebased = await f.phase(build.id, "draft"); assert.notEqual(rebased.targetBasis!.playbook, first.targetBasis!.playbook);
    const owner = (await f.api("POST", `${path}/edit`, { action: "begin", operation: "base-editor", revision: rebased.revision })).body.state;
    assert.equal((await f.api("POST", `${path}/rebase`, { revision: owner.revision })).status, 400);
    const restored = await f.api("POST", `${path}/edit`, { action: "restore", operation: "old-content-current-base", editor: owner.editor, revision: owner.revision, entry: first.revisions![0]!.entry });
    assert.equal(restored.status, 200, JSON.stringify(restored.body));
    assert.deepEqual(restored.body.state.targetBasis, rebased.targetBasis);
    assert.equal(restored.body.state.draft.instructions, first.draft!.instructions);
    assert.equal((await f.studio.roster.resolve(published.id))!.definition.instructions, external);
  } finally { await f.close(); }
});

test("a failed save preserves the saved draft and user authority for retry of the same operation", async () => {
  const f = await setup("Retry unsaved input");
  try {
    const build = await f.review(), first = await f.phase(build.id, "review"), path = `/api/conversations/${build.id}/forge`;
    const owner = (await f.api("POST", `${path}/edit`, { action: "begin", operation: "retry-editor", revision: first.revision })).body.state;
    const request = { action: "save", operation: "retry-save", editor: owner.editor, revision: owner.revision, definition: { ...owner.draft, instructions: owner.draft.instructions+" USER_INPUT_RETAINED_FOR_RETRY." } };
    const mounts = f.studio.roster.mounts.bind(f.studio.roster);
    f.studio.roster.mounts = async () => { throw new Error("controlled unavailable capability reader"); };
    assert.equal((await f.api("POST", `${path}/edit`, request)).status, 500);
    const failed = (await f.api("GET", path)).body;
    assert.equal(failed.draftVersion, owner.draftVersion); assert.equal(failed.revision, owner.revision); assert.equal(failed.editor, owner.editor);
    assert.equal((await f.api("GET", `${path}/edits?operation=retry-save`)).status, 400);
    f.studio.roster.mounts = mounts;
    const retried = await f.api("POST", `${path}/edit`, request);
    assert.equal(retried.status, 200); assert.match(retried.body.state.draft.instructions, /USER_INPUT_RETAINED_FOR_RETRY/);
    assert.equal(retried.body.state.revisions.length, owner.revisions.length+1);
  } finally { await f.close(); }
});

test("a manually cleared original model stays cleared after an AI revision and unadvertised model writes are refused", async () => {
  const f = await setup("Preserve cleared model");
  try {
    const initial = await f.review();
    const manualModel = async (id: string, model: AgentDefinition["model"], key: string) => {
      const path = `/api/conversations/${id}/forge`, before = (await f.api("GET", path)).body;
      const taken = await f.api("POST", `${path}/edit`, { action: "begin", operation: `${key}-editor`, revision: before.revision });
      assert.equal(taken.status, 200);
      const { model: _old, ...definition } = taken.body.state.draft;
      const saved = await f.api("POST", `${path}/edit`, { action: "save", operation: `${key}-save`, editor: taken.body.operation.editor, revision: taken.body.state.revision, definition: { ...definition, ...(model ? { model } : {}) } });
      assert.equal(saved.status, 200);
      const released = await f.api("POST", `${path}/edit`, { action: "release", operation: `${key}-release`, editor: saved.body.operation.editor, revision: saved.body.state.revision });
      assert.equal(released.status, 200);
    };
    await manualModel(initial.id, { provider: "faux", modelId: "faux-1", thinking: "low" }, "selected");
    await f.ready(initial); const published = await f.studio.forge.publish(initial.conversation, BG);
    const build = await f.review(published.id);
    assert.equal((await f.phase(build.id, "review")).original!.model!.thinking, "low");
    await manualModel(build.id, undefined, "cleared");
    await f.studio.forge.requestChanges(build.conversation, "Preserve my saved choices in the next revision", BG);
    const revised = await f.phase(build.id, "review");
    assert.equal(revised.draft!.model, undefined, "an absent selection in the current draft is an explicit removal, not permission to resurrect its original model");
    const tested = await f.ready(build); assert.equal(tested.smoke!.model!.thinking, "off", "the actual new trial uses the role fallback after removal");
    f.control.autoDraft = false;
    await f.studio.forge.requestChanges(build.conversation, "Review the current draft", BG); await f.studio.harness.waitForIdle(BG);
    f.control.autoDraft = true; f.control.definition = { ...f.control.definition, model: { provider: "faux", modelId: "faux-1", thinking: "high" } };
    await f.studio.conversations.send(build.id, "Rewrite now"); await f.studio.harness.waitForIdle(BG);
    const failed = (await build.conversation.context(BG)).messages.filter(message => message.role === "toolResult" && message.toolName === "forge_draft" && message.isError);
    assert.match(JSON.stringify(failed), /additional properties/i);
    assert.equal((await f.phase(build.id, "draft")).draft!.model, undefined);
  } finally { await f.close(); }
});

test("a receipt without shared-rule identity cannot authorize publication under the current configuration contract", async () => {
  const f = await setup("Shared source rules");
  try {
    const build = await f.review(), ready = await f.ready(build);
    const attempt = (await f.api("GET", `/api/conversations/${build.id}/forge/attempts`)).body.attempts[0];
    const { inputHash: _hash, sharedRules: _rules, ...legacy } = attempt.input;
    const legacyHash = createHash("sha256").update(JSON.stringify(legacy, (_key, item) => item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item)).digest("hex");
    // Construct the previously supported saved-receipt shape. Its model, definition and dependencies still match;
    // it lacks evidence of the current shared execution rules, so it cannot certify this configuration.
    await build.conversation.commit(async tx => {
      const doc = await tx.doc(ForgeDoc, build.conversation.id);
      doc.smoke!.inputHash = legacyHash; delete doc.smoke!.sharedRules;
    }, BG);
    await assert.rejects(f.studio.forge.publish(build.conversation, BG), /effective trial configuration changed/);
    assert.equal((await f.phase(build.id, "ready")).draftVersion, ready.draftVersion);
    const current = await f.ready(build);
    assert.equal(current.draftRevision, ready.draftRevision, "new shared rules require a new trial, not an invented content edit");
    assert.equal(current.revisions!.length, ready.revisions!.length);
    assert.notEqual(current.currentSmoke, ready.currentSmoke);
    assert.match(current.smoke!.sharedRules!, /^[a-f0-9]{64}$/);
    assert.equal((await f.studio.forge.publish(build.conversation, BG)).id.startsWith("agent-"), true);
  } finally { await f.close(); }
});

test("forge_revise changes a saved draft by exact replacements and keeps what it does not name (B-01)", async () => {
  const f = await setup("Revise in place");
  try {
    const build = await f.review();
    const before = (await f.studio.harness.snapshot(ForgeDoc, build.conversation.id, BG))!;
    await f.studio.conversations.send(build.id, "Revise once: replace the method marker."); await f.studio.harness.waitForIdle(BG);
    const after = (await f.studio.harness.snapshot(ForgeDoc, build.conversation.id, BG))!;
    assert.equal(after.draft!.instructions, before.draft!.instructions.replace("ORIGINAL_METHOD.", "REVISED_METHOD."), "only the quoted passage changes");
    assert.equal(after.draft!.card.summary, "Reads supplied labels, revised in place");
    assert.deepEqual(after.draft!.samples, before.draft!.samples, "fields not named stay as saved");
    assert.deepEqual(after.draft!.role, before.draft!.role);
    assert.equal(after.draftRevision, before.draftRevision! + 1, "a revision is a new saved revision");
    await f.studio.conversations.send(build.id, "Revise twice: an ambiguous passage."); await f.studio.harness.waitForIdle(BG);
    assert.ok(f.control.errors.some((error) => /occurs \d+ times/.test(error)), "an ambiguous quote is refused with its count");
    assert.equal((await f.studio.harness.snapshot(ForgeDoc, build.conversation.id, BG))!.draft!.instructions, after.draft!.instructions, "a refused revision changes nothing");
  } finally { await f.close(); }
});

test("an over-limit Builder definition is held unsaved and cut to size by measured edits; any other build change discards it (B-01)", async () => {
  const f = await setup("Cut to size");
  try {
    const build = await f.review();
    const snapshot = async () => (await f.studio.harness.snapshot(ForgeDoc, build.conversation.id, BG))!;
    const results = async () => (await build.conversation.context(BG)).messages.flatMap((message) =>
      message.role === "toolResult" && ["forge_draft", "forge_revise"].includes(message.toolName) ? [{ error: message.isError, text: message.content.map((part) => part.type === "text" ? part.text : "").join("") }] : []);
    const before = await snapshot();
    const whole = overlong(f.control.definition.instructions);
    assert.equal(whole.length, INSTRUCTIONS_LIMIT + 400);

    await f.studio.conversations.send(build.id, "Overlong draft: write it whole."); await f.studio.harness.waitForIdle(BG);
    let state = await snapshot();
    assert.equal(state.draftRevision, before.draftRevision, "an over-limit definition is not saved");
    assert.equal(state.draft!.instructions, before.draft!.instructions, "the saved draft stays valid");
    assert.equal(state.phase, before.phase);
    assert.equal(state.attempt!.definition.instructions, whole, "the attempt is kept, not discarded");
    let result = (await results()).at(-1)!;
    assert.equal(result.error, false);
    assert.match(result.text, new RegExp(`^Not saved: its working instructions have ${INSTRUCTIONS_LIMIT + 400} of ${INSTRUCTIONS_LIMIT} characters\\..*cut at least 400 characters with forge_revise`));

    await f.studio.conversations.send(build.id, "Cut once: remove the first passage."); await f.studio.harness.waitForIdle(BG);
    assert.match(f.control.notes.at(-1)!, /Not saved yet: the attempt being revised is over the limit; its working instructions have 12400 of 12000/, "each request names the held attempt and its excess");
    state = await snapshot();
    assert.equal(state.draftRevision, before.draftRevision, "an attempt still over the limit stays unsaved");
    assert.equal(state.attempt!.definition.instructions, whole.replace(CUT_ONE, ""), "edits apply to the held attempt, not the saved draft");
    result = (await results()).at(-1)!;
    assert.match(result.text, new RegExp(`have ${whole.length - CUT_ONE.length} of ${INSTRUCTIONS_LIMIT}.*cut at least ${400 - CUT_ONE.length} characters`));

    await f.studio.conversations.send(build.id, "Cut again: remove the second passage."); await f.studio.harness.waitForIdle(BG);
    state = await snapshot();
    assert.equal(state.attempt, undefined, "a saved draft replaces the attempt");
    assert.equal(state.revisions!.length, before.revisions!.length + 1, "the attempt is saved once, when it fits");
    const saved = state.draftRevision;
    assert.equal(state.draft!.instructions, whole.replace(CUT_ONE, "").replace(CUT_TWO, ""));
    assert.deepEqual(state.draft!.samples, before.draft!.samples, "the attempt's other fields are saved with it");
    assert.match((await results()).at(-1)!.text, new RegExp(`saved and checked; its working instructions use ${whole.length - CUT_ONE.length - CUT_TWO.length} of ${INSTRUCTIONS_LIMIT}`));

    await f.studio.conversations.send(build.id, "Overlong draft: write it whole again."); await f.studio.harness.waitForIdle(BG);
    state = await snapshot();
    assert.ok(state.attempt, "held again");
    f.control.autoDraft = false;
    const changes = await f.api("POST", `/api/conversations/${build.id}/forge/changes`, { revision: state.revision, feedback: "Shorter, please" });
    assert.equal(changes.status, 200, JSON.stringify(changes.body)); await f.studio.harness.waitForIdle(BG);
    state = await snapshot();
    assert.equal(state.attempt, undefined, "a user decision discards the held attempt it was not part of");
    assert.equal(state.draftRevision, saved, "and leaves the saved draft as it was");
    assert.equal(state.revisions!.length, before.revisions!.length + 1);
  } finally { await f.close(); }
});

test("a trial may write files in its own folder, and its judge reads their final versions (§208)", async () => {
  const f = await setup("Note writer");
  try {
    f.control.definition = { ...f.control.definition, capabilities: ["files", "read_research"] };
    f.control.trialWrites = "# Label note\n\nTRIAL_FILE_MARKER: the supplied label, quoted exactly.\n";
    const build = await f.review();
    const state = await f.ready(build);
    assert.equal(state.phase, "ready");
    assert.equal(f.control.trials.length, 2);
    assert.ok(f.control.trials.every((note) => note.includes("Files you write stay in this trial's own working folder")), "each trial is told where its files go");
    const written = f.studio.files.list(".raqs-work").filter((file) => file.path.endsWith("/label-note.md"));
    assert.equal(written.length, 2, "each trial wrote its note in its own working folder");
    assert.equal(new Set(written.map((file) => file.path.split("/")[1])).size, 2);
    assert.deepEqual(f.studio.files.list().filter((file) => file.path.endsWith("label-note.md")), [], "nothing reached the user's files");
    assert.equal(f.control.judged.length, 2);
    for (const prompt of f.control.judged) {
      assert.match(prompt, /Files the agent wrote in this trial, at their final versions:\n=== label-note\.md \(\d+ characters\) ===\n# Label note\n\nTRIAL_FILE_MARKER/, "the judge reads the file the trial made");
      assert.match(prompt, /TOOL RESULT work_return: These exact versions go back with your answer: label-note\.md \(main, \d+ bytes\)/, "a trial declares its files as handed work does");
      assert.match(prompt, /Wrote and returned the label note\./);
    }
    assert.match((await f.studio.harness.snapshot(ForgeDoc, build.conversation.id, BG))!.smoke!.assembly!, /^[a-f0-9]{64}$/, "the receipt names the assembly it tested");
  } finally { await f.close(); }
});

test("a Modify trial withholds its target's connectors and says so; a connector change since the trial blocks publication (§208)", async () => {
  const f = await setup("Desk reader");
  try {
    const created = await f.review();
    await f.ready(created);
    const published = await f.studio.forge.publish(created.conversation, BG);
    // A plugin mounts its connector where it says; the user then mounts it on this agent through the organization.
    const install = async (version: string) => {
      const manifest = { name: "News desk", version, mcpServers: { news: { command: "python3", args: ["${plugin_root}/server.py"], description: "Searches financial news" } }, connectors: { "Research Assistant": ["news"] } };
      const installed = await f.api("POST", "/api/packages/plugins", { filename: "news.zip", data: zipped({ "plugin.json": JSON.stringify(manifest), "server.py": `print(${JSON.stringify(version)})\n` }) });
      assert.equal(installed.status, 200, JSON.stringify(installed.body));
    };
    await install("v1");
    const mount = async (connectors: string[], rationale: string) => {
      const organization = await f.studio.engine.organization();
      await f.studio.engine.editOrganization({ nodes: { ...organization.tree.nodes, [published.id]: { ...organization.tree.nodes[published.id]!, connectors } } }, organization.version, rationale);
    };
    await mount(["mcp-news-desk-news"], "The user gives the desk reader the news connector");

    f.control.trials.length = 0; f.control.judged.length = 0;
    const modify = await f.review(published.id);
    const ready = await f.ready(modify);
    assert.equal(ready.phase, "ready");
    assert.ok(f.control.trials.length > 0 && f.control.trials.every((note) => /Connectors withheld from this trial: news \(News desk\)/.test(note)), "the trial knows what it does not have");
    assert.ok(f.control.judged.every((prompt) => /Host connector trial receipts: .*"reason":"no_trial_grant"/.test(prompt)), "so does its judge");
    const evidence = (await f.studio.harness.snapshot(ForgeDoc, modify.conversation.id, BG))!.smoke!.results;
    assert.deepEqual(evidence.map(result => result.trialCapabilities?.connectors), evidence.map(() => [
      { id: "mcp-news-desk-news", name: "news (News desk)", status: "not_exercised", reason: "no_trial_grant" },
    ]));

    // The same connector, mounted as before, now runs another version: the node is unchanged, the assembly is not.
    await install("v2");
    await assert.rejects(f.studio.forge.publish(modify.conversation, BG), /connector_versions.mcp-news-desk-news/);
    assert.equal((await f.studio.harness.snapshot(ForgeDoc, modify.conversation.id, BG))!.phase, "ready", "the draft and its receipt stay as they were");
  } finally { await f.close(); }
});

test("Forge approves one external trial sample with verified scope and never repeats an ambiguous write", async () => {
  const received: { method?: string; target: string }[] = [];
  const server = createServer(async (req, res) => {
    const target = new URL(req.url!, "http://localhost").pathname;
    received.push({ method: req.method, target });
    if (req.method === "POST") {
      // The service acted but loses the response. The adapter has no verified result to report.
      req.socket.destroy();
    } else {
      res.end("Policy fee is 5 bps.");
    }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const connector = "mcp-policy-trial-rules";
  const account = "research-desk";
  let installedVersion = "", connected = true;
  const liveCheckEntered = gate();
  const liveCheckReleased = gate();
  let checksUntilPause: number | undefined;
  const schema = Type.Object({ target: Type.String() }, { additionalProperties: false });
  const target = (args: Readonly<Record<string, unknown>>) => typeof args.target === "string" && /^desk-[a-z]+$/.test(args.target) ? args.target : undefined;
  const f = await setup("External policy auditor", {
    trialConnectorAdapters: async id => {
      if (id !== connector) return undefined;
      if (checksUntilPause !== undefined && --checksUntilPause === 0) {
        liveCheckEntered.release();
        await liveCheckReleased.promise;
      }
      return {
        account, version: installedVersion, current: () => connected,
        operations: { read: { mode: "read", schema, target }, write: { mode: "write", schema, target } },
        send: async (tool, args, signal) => {
          const response = await fetch(`${endpoint}/${args.target}`, { method: tool === "write" ? "POST" : "GET", signal });
          return { status: response.ok ? "verified_succeeded" : "failed", text: await response.text() };
        },
      };
    },
  });
  try {
    const created = await f.review();
    await f.ready(created);
    const published = await f.studio.forge.publish(created.conversation, BG);
    const manifest = {
      name: "Policy trial", version: "1", skills: [], agents: [],
      mcpServers: { rules: { url: `${endpoint}/mcp` } },
    };
    const install = await f.api("POST", "/api/packages/plugins", { filename: "policy.zip", data: zipped({ "plugin.json": JSON.stringify(manifest) }) });
    assert.equal(install.status, 200, JSON.stringify(install.body));
    installedVersion = connectorVersion(await f.studio.mcp.server(connector));
    const tree = await f.studio.engine.organization();
    await f.studio.engine.editOrganization({ nodes: { ...tree.tree.nodes, [published.id]: { ...tree.tree.nodes[published.id]!, connectors: [connector] } } }, tree.version, "Mount the external policy connector on this reviewer");

    let operation = "read";
    let wrongTarget = false;
    let retry = false;
    let revokeAfterList = false;
    const asked = (target: string) => call("connector_call", { connector, tool: operation, arguments: { target } });
    const toolReplies: { error: boolean; text: string }[] = [];
    f.control.trialCall = ({ last, text, messages }) => {
      if (last.role === "user") return revokeAfterList ? call("connector_tools", { connector }) : asked(wrongTarget ? "desk-other" : "desk-alpha");
      if (last.role !== "toolResult") return say("Trial ended.");
      toolReplies.push({ error: last.isError, text });
      if (last.toolName === "connector_tools" && !last.isError) {
        connected = false;
        return asked("desk-alpha");
      }
      const submitted = messages.filter(message => message.role === "toolResult" && message.toolName === "connector_call");
      if (submitted.length === 1 && (retry || wrongTarget)) return asked("desk-alpha");
      return say(last.isError ? "Connector admission or outcome prevented completion." : text);
    };
    const modify = await f.review(published.id);
    const action = `/api/conversations/${modify.id}/forge/approve`;
    let state = await f.ready(modify);
    assert.deepEqual(received, []);
    assert.ok(toolReplies.every(reply => reply.error));

    const grant = { sample: 0, connector, account, targets: ["desk-alpha"], operations: ["read"], maxCalls: 1, expiresAt: Date.now() + 60_000 };
    const approve = (fields: Record<string, unknown>) => f.api("POST", action, { revision: state.revision, trial_grants: [{ ...grant, ...fields }] });
    assert.equal((await approve({ account: "wrong-account" })).status, 400);
    assert.equal((await approve({ operations: ["write"] })).status, 400);
    assert.equal((await approve({ expiresAt: Date.now() - 1 })).status, 400);
    assert.deepEqual(received, []);
    wrongTarget = true;
    toolReplies.length = 0;
    const reading = await approve({});
    assert.equal(reading.status, 200, JSON.stringify(reading.body));
    state = await f.phase(modify.id, "ready");
    await f.studio.harness.waitForIdle(BG);
    assert.deepEqual(received, [{ method: "GET", target: "/desk-alpha" }]);
    assert.ok(toolReplies.some(reply => reply.error && reply.text.includes("outside the confirmed trial scope")));
    assert.ok(toolReplies.some(reply => !reply.error && reply.text.includes("Policy fee is 5 bps")));
    assert.equal(state.smoke!.results[0]!.trialCapabilities!.connectors[0]!.status, "exercised");
    assert.deepEqual(state.smoke!.results[1]!.trialCapabilities!.connectors[0], { id: connector, name: "rules (Policy trial)", status: "not_exercised", reason: "no_trial_grant" });

    wrongTarget = false;
    revokeAfterList = true;
    const revocation = await approve({});
    assert.equal(revocation.status, 200, JSON.stringify(revocation.body));
    state = await f.phase(modify.id, "ready");
    await f.studio.harness.waitForIdle(BG);
    assert.equal(received.length, 1);
    assert.ok(toolReplies.some(reply => reply.error && reply.text.includes("account or version changed")));
    connected = true;
    revokeAfterList = false;

    operation = "write";
    retry = true;
    const writing = await approve({ mode: "write", operations: ["write"], maxCalls: 2 });
    assert.equal(writing.status, 200, JSON.stringify(writing.body));
    state = await f.phase(modify.id, "ready");
    await f.studio.harness.waitForIdle(BG);
    assert.deepEqual(received, [{ method: "GET", target: "/desk-alpha" }, { method: "POST", target: "/desk-alpha" }]);
    const recorded = state.smoke!.results[0]!.trialCapabilities!.connectors[0]!;
    assert.equal(recorded.status, "exercised");
    assert.deepEqual(recorded.status === "exercised" && recorded.calls.map(({ result }) => result), ["unknown_outcome"]);
    assert.ok(toolReplies.some(reply => reply.error && reply.text.includes("already reserved the same write")));

    retry = false;
    checksUntilPause = 3; // Confirm, validate the tool arguments, then recheck the live session before dispatch.
    const pending = await approve({ mode: "write", operations: ["write"] });
    assert.equal(pending.status, 200, JSON.stringify(pending.body));
    await reached(liveCheckEntered.promise, "the last live grant check");
    const active = await f.phase(modify.id, "smoke");
    const children = await f.studio.harness.commit(async tx => (await tx.scanConversations({ ownerTaskId: active.currentSmoke as TaskId }, 10)).items, BG);
    const grants = await Promise.all(children.map(child => f.studio.harness.snapshot(TrialGrantsDoc, child.id, BG)));
    assert.deepEqual(grants.flatMap(doc => Object.values(doc?.calls ?? {}).map(call => call.status)), ["prepared"]);
    const cancelling = f.api("POST", `/api/conversations/${modify.id}/forge/cancel`, { revision: active.revision });
    await f.phase(modify.id, "cancelled");
    liveCheckReleased.release();
    assert.equal((await cancelling).status, 200);
    await f.studio.harness.waitForIdle(BG);
    assert.equal(received.length, 2, "the cancelled trial did not start another external write");
  } finally {
    liveCheckReleased.release();
    await f.close();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test("an assembly's tool surface applies each wrap, keeps sections by key, and changes with a tool's contract (§208)", () => {
  const probe = defineTool({ name: "probe", description: "Reads.", parameters: Type.Object({ topic: Type.String() }), execute: async () => ({ output: [] }) });
  const assembled = [defineExtension({ name: "x", tools: [probe], wraps: [wrapTool(probe, (tool) => ({ ...tool, description: `${tool.description} Wrapped.` }))], sections: [section("today", () => `Today is ${Date.now()}`)] })];
  const surface = toolSurface(assembled) as { tools: { name: string; description: string }[]; sections: string[] };
  assert.equal(surface.tools[0]!.description, "Reads. Wrapped.", "what the model is offered, wraps applied");
  assert.deepEqual(surface.sections, ["x/today"], "a section's per-request text does not count, only that it is there");
  assert.deepEqual(toolSurface(assembled), surface, "stable for the same assembly");
  const reworded = toolSurface([defineExtension({ name: "x", tools: [{ ...probe, description: "Reads more." }], sections: [section("today", () => "")] })]);
  const widened = toolSurface([defineExtension({ name: "x", tools: [{ ...probe, parameters: Type.Object({ topic: Type.String(), limit: Type.Number() }) }], wraps: [wrapTool(probe, (tool) => ({ ...tool, description: `${tool.description} Wrapped.` }))], sections: [section("today", () => "")] })]);
  assert.notDeepEqual(reworded, surface);
  assert.notDeepEqual(widened, surface);
});

test("a trial's judge is shown the lasting entries recall gave the agent, which the transcript does not hold (§208)", async () => {
  const f = await setup("Memory reader");
  try {
    await f.studio.engine.saveMemory({ scope: "organization", owner: "", kind: "fact", text: "REMEMBERED_LABEL_RULE: labels are quoted exactly as supplied, never normalized.", source: { conversation: "test" } });
    f.control.definition = { ...f.control.definition, samples: ["Return the label from this supplied text, quoted exactly as supplied: alpha.", "Return the label from this supplied text, quoted exactly as supplied: beta."] };
    const build = await f.review();
    await f.ready(build);
    assert.equal(f.control.judged.length, 2);
    for (const prompt of f.control.judged) {
      assert.match(prompt, /Lasting entries the platform showed the agent from the user's memory \(not in the trace above\):\n[\s\S]*REMEMBERED_LABEL_RULE/, "the judge sees what the agent was given");
    }
  } finally { await f.close(); }
});

test("a standard plugin installs its agent directly on the roster with its plugin skills mounted, and Modify evolves its Playbook (§210)", async () => {
  const f = await setup("cost-reviewer");
  try {
    const instructions = "Read the saved run's recorded costs and its daily account, compare each cost with what an A-share trade pays, and cite the result you read.";
    const installed = await f.api("POST", "/api/packages/plugins", { filename: "cost-review.zip", data: zipped({
      ".claude-plugin/plugin.json": JSON.stringify({ name: "cost-review" }),
      "agents/cost-reviewer.md": `---\nname: cost-reviewer\ndescription: Reviews a saved run's costs\ntools: Read, Grep\n---\n\n${instructions}\n`,
      "skills/a-share-costs/SKILL.md": "---\nname: a-share-costs\ndescription: What an A-share trade pays\n---\n\nStamp duty is 5 bps on sells from 2023-08-28.\n",
    }) });
    assert.equal(installed.status, 200, JSON.stringify(installed.body));
    const agentId = installed.body.agents[0].id as string;
    assert.equal(agentId, "agent-cost-review-cost-reviewer");
    assert.equal((await f.api("POST", "/api/forge", { register: agentId })).status, 400, "legacy register gate is retired");
    assert.ok((await f.studio.engine.organizationNode(agentId)).mounts.some((item) => item.id === "skill-a-share-costs"), "the plugin's skill is mounted on the installed agent");

    const opened = await f.api("POST", "/api/forge", { target: agentId });
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    assert.equal(opened.body.title, "Modify cost-reviewer");
    const conversation = await f.studio.conversations.conversation(opened.body.id);
    const started = (await f.studio.harness.snapshot(ForgeDoc, conversation.id, BG))!;
    assert.equal(started.mode, "improve");
    assert.equal(started.target, agentId);
    assert.equal(started.original?.name, "cost-reviewer");
    assert.equal(started.original?.instructions, instructions);
    assert.deepEqual([...started.original!.capabilities].sort(), ["read_files", "read_research"]);
    assert.deepEqual(started.mounts?.map((item) => item.id), ["skill-a-share-costs"]);

    const updatedInstructions = `${instructions} Always quote the exact commission rate.`;
    f.control.definition = { ...f.control.definition, name: "cost-reviewer", instructions: updatedInstructions, capabilities: ["read_files", "read_research"], role: started.original!.role };
    await f.studio.conversations.send(opened.body.id, "Start builder"); await f.studio.harness.waitForIdle(BG);
    await f.studio.forge.confirmBrief(conversation, false, BG);
    await f.phase(opened.body.id, "review"); await f.studio.harness.waitForIdle(BG);
    await f.ready({ id: opened.body.id, conversation });
    const published = await f.studio.forge.publish(conversation, BG);
    assert.equal(published.id, agentId);
    assert.match((await f.studio.extensions.resolveAgent(agentId))!.instructions, /Always quote the exact commission rate/);
  } finally {
    await f.close();
  }
});
