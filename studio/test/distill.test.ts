// In-chat one-sentence capability distillation (`capability_propose` + `raqs.capability-verify`):
// distills a reusable Skill (default) or specialist Agent from an ordinary conversation, verifies it in a sandbox
// with independent quality review, self-repairs failed trial rounds automatically by superseding the draft proposal,
// supports inline `/api/proposals/:id/edit`, and adopts cleanly in one click.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { TaskId } from "@earendil-works/pi-durable";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai/utils/transcript";
import { DistillDoc, type DistillItem } from "../src/agents/distill.ts";
import { agentId } from "../src/agents/roster.ts";
import { startGateway } from "../src/http/server.ts";
import { call, type Fixture, openStudio, PLATFORM, say, scriptedModels, startEngine, zipped } from "./support.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

test("capability_propose distills a Skill in chat, auto-repairs a failed sandbox round via supersedes, supports inline edit, and mounts on adoption", async () => {
  let judgeCount = 0;
  let repairCount = 0;
  let editQualityChecks = 0;
  const releaseReview = Promise.withResolvers<void>();
  const models = scriptedModels(async ({ messages, last, text }) => {
    const system = getCurrentSystemPrompt(messages) ?? "";
    if (system.includes("You judge one sandbox test")) {
      judgeCount += 1;
      // Fail Round 1's first trial, pass all trials on Round 2 after auto-repair!
      const pass = judgeCount > 2;
      return call("record_verdict", {
        passed: pass,
        reasons: pass ? "Read the skill and applied both stamp duty and minimum commission." : "Forgot to mention the CNY 5 minimum commission on small lots.",
      });
    }
    if (system.includes("You review a distilled capability")) {
      if (text.includes("A-share Cost Audit Checklist")) {
        editQualityChecks++;
        await releaseReview.promise;
      }
      return call("record_quality_review", { passed: true, reasons: "Reusable, concrete A-share cost checklist with no one-run handles." });
    }
    if (system.includes("You repair a drafted capability")) {
      repairCount += 1;
      return call("repair_capability", {
        description: "Checklist for auditing A-share trading costs including stamp duty and CNY 5 minimum commission",
        instructions:
          "1. Check sell-side stamp duty (5 bps from 2023-08-28, 10 bps earlier).\n2. Check bilateral transfer fee (0.1 bp).\n3. Check broker commission and enforce the CNY 5 minimum per order on small trades.",
      });
    }
    if (system.includes("This is a sandbox test run")) {
      if (last.role === "user") {
        const match = /skill-[a-z0-9-]+/.exec(system);
        return call("skill_read", { skill: match?.[0] ?? "skill-a-share-cost-audit" });
      }
      return say("Audited using the A-share cost checklist: 5 bps sell stamp duty and CNY 5 minimum commission checked.");
    }
    if (last.role === "user" && text.includes("沉淀成技能")) {
      return call("capability_propose", {
        kind: "skill",
        name: "A-share Cost Audit",
        description: "Checklist for auditing A-share trading costs in backtests",
        instructions: "1. Check sell-side stamp duty (5 bps from 2023-08-28).\n2. Check bilateral transfer fee (0.1 bp).",
        rationale: "The user asked to distill our A-share cost verification workflow into a reusable skill.",
        samples: [
          "Audit whether a 2024 A-share backtest charging 5 bps per side and 0 sell tax is realistic.",
          "Check the cost impact on CNY 10,000 small-lot orders in our A-share test.",
        ],
      });
    }
    if (last.role === "toolResult" && last.toolName === "capability_propose") {
      return say("I have proposed the A-share Cost Audit skill and started sandbox verification.");
    }
    return say("ok");
  });

  const studio = await openStudio(fixture, models, "distill-skill");
  const gateway = await startGateway(studio, { port: 0 });
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${gateway.port}${path}`, {
      method,
      headers: { "content-type": "application/json", "x-raqs-token": gateway.token },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() as any };
  };

  try {
    const chat = await studio.conversations.create("A-share cost discussion");
    await studio.conversations.send(chat.id, "把刚才这套A股成本核查方法沉淀成技能");
    const conv = await studio.conversations.conversation(chat.id);

    let item: DistillItem | undefined;
    for (let tries = 0; tries < 600; tries++) {
      const doc = await studio.harness.snapshot(DistillDoc, conv.id, BG);
      item = Object.values(doc?.items ?? {})[0];
      if (item && (item.status === "ready" || item.status === "failed" || item.status === "not_offered")) break;
      await delay(25);
    }
    await studio.harness.waitForIdle(BG);

    assert.ok(item, "distill record created");
    assert.equal(item.status, "ready", `expected ready, got ${JSON.stringify(item)}`);
    assert.equal(repairCount, 1, "background verification automatically repaired the failed Round 1 draft");
    assert.equal(item.round, 1);
    const original = (await studio.engine.proposals("superseded")).find(proposal => proposal.asset_id === item!.assetId)!;
    assert.equal(original.reviews.at(-1)?.passed, false, "the first round's failed result remains auditable");
    assert.deepEqual(item.trials?.map(trial => trial.task), original.reviews.at(-1)?.findings.filter(finding => typeof finding.task === "string").map(finding => finding.task), "repair reruns the same sample cases");

    // HTTP distill endpoint exposes the verified item.
    const distillRes = await api("GET", `/api/conversations/${chat.id}/distill`);
    assert.equal(distillRes.status, 200);
    assert.equal(distillRes.body.items[item.buildId].status, "ready");

    // Draft proposals endpoint shows ONLY the repaired waiting proposal (the Round 1 draft was superseded!).
    const draftsRes = await api("GET", "/api/proposals?state=draft");
    assert.equal(draftsRes.status, 200);
    const matchingDrafts = draftsRes.body.proposals.filter((p: { asset_id: string }) => p.asset_id === item!.assetId);
    assert.equal(matchingDrafts.length, 1, "Round 1 draft was superseded cleanly by Round 2");
    assert.equal(matchingDrafts[0].id, item.proposalId);
    assert.equal(matchingDrafts[0].standing, "waiting");
    assert.match(matchingDrafts[0].asset.content.instructions, /CNY 5 minimum per order/);

    // User edits the proposal inline before adopting via POST /api/proposals/:id/edit.
    const edited = await api("POST", `/api/proposals/${item.proposalId}/edit`, {
      name: "A-share Cost Audit Checklist",
      scope: "Auditing A-share stamp duty, transfer fees, and minimum commission",
      instructions: `${matchingDrafts[0].asset.content.instructions}\n4. Report net return difference in bps.`,
    });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    const editedId = edited.body.proposal_id as string;
    assert.notEqual(editedId, item.proposalId);
    const checking = (await api("GET", `/api/conversations/${chat.id}/distill`)).body.items[item.buildId];
    assert.equal(checking.proposalId, editedId);
    assert.equal(checking.status, "verifying");
    const tooEarly = await api("POST", `/api/proposals/${editedId}/decide`, { approve: true });
    assert.equal(tooEarly.status, 409, "an edit cannot use its preceding proposal's review");
    releaseReview.resolve();
    for (let tries = 0; tries < 600; tries++) {
      const fresh = (await studio.harness.snapshot(DistillDoc, conv.id, BG))?.items[item.buildId];
      if (fresh?.status === "ready") break;
      await delay(25);
    }
    assert.equal(editQualityChecks, 1);

    // Adopt in 1 click and mount on research-assistant.
    const decided = await api("POST", `/api/proposals/${editedId}/decide`, {
      approve: true,
      mount_on: ["research-assistant"],
    });
    assert.equal(decided.status, 200, JSON.stringify(decided.body));
    const adopted = (await api("GET", `/api/conversations/${chat.id}/distill`)).body.items[item.buildId];
    assert.equal(adopted.decision, "adopted");

    const org = await studio.engine.organization();
    assert.ok(org.skills.some((s) => s.id === item!.assetId && s.name === "A-share Cost Audit Checklist"));
    assert.ok((await studio.engine.organizationNode("research-assistant")).mounts.some((m) => m.id === item!.assetId));
  } finally {
    releaseReview.resolve();
    await gateway.close();
    await studio.close();
  }
});

test("specialist Agent drafts use exact direct and Plugin Skills through inline edits, trials, and adoption", async () => {
  const specialist = agentId("Filing Footnote Auditor");
  const skillId = "skill-filing-footnote-source";
  const packageId = "plugin-filing-disclosures";
  const packageSkill = "skill-filing-disclosure-scope";
  const opened: string[] = [];
  const refused: string[] = [];
  const memory = "Filing footnote citations use the printed page number and the fiscal year.";
  let pluginRef: string;
  const reviewed: string[] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    const system = getCurrentSystemPrompt(messages) ?? "";
    if (system.includes("You judge one sandbox test")) {
      assert.ok(text.includes(memory), "the judge can see the organizational memory shown to the trial");
      return call("record_verdict", { passed: true, reasons: "Stayed within read-only scope and cited pages." });
    }
    if (system.includes("You review a distilled capability")) {
      reviewed.push(text);
      if (text.includes("Unverified Footnote Auditor")) return call("record_quality_review", { passed: false, reasons: "The manual changes do not meet the capability review." });
      return call("record_quality_review", { passed: true, reasons: "Clear specialist boundary and concrete instructions." });
    }
    if (system.includes("This is a sandbox test run")) {
      if (last.role === "user") return call("skill_read", { skill: skillId });
      if (last.role === "toolResult" && last.toolName === "skill_read" && !last.isError) {
        if (text.includes("Use the original filing")) {
          opened.push(skillId);
          return call("skill_read", { skill: packageSkill, part: "references/scope.md" });
        }
        if (text.includes("Exclude volunteered operating anecdotes from guarantees.")) opened.push(packageSkill);
      }
      if (last.role === "toolResult" && last.toolName === "skill_read" && last.isError) refused.push(text);
      return say("Extracted 2 hypotheses with page citations (pp. 4, 9).");
    }
    if (last.role === "user" && (text.includes("沉淀成专员") || text.includes("更新专员"))) {
      const updating = text.includes("更新专员");
      const detaching = text.includes("解挂");
      return call("capability_propose", {
        kind: "agent",
        ...(updating ? { mode: "update", target_id: specialist } : {}),
        name: "Filing Footnote Auditor",
        description: "Reads annual filings in isolated context and flags off-balance-sheet footnote items with page citations.",
        instructions: "Read the filing sections in the resource library, list every off-balance-sheet commitment or contingent liability, and cite exact pages. Never run backtests or edit files." + (updating ? " Include the fiscal year in every citation." : ""),
        rationale: "Long filing audits require isolated context and read-only research permissions.",
        ...(updating ? {} : { owns: ["Auditing filing footnotes and contingent liabilities with page citations"], not_owns: ["Running backtests", "Writing workspace files"], capabilities: ["read_research"], tags: ["filings"] }),
        mounts: updating ? [skillId] : [skillId, pluginRef],
        ...(detaching ? { mounts_remove: [packageId] } : {}),
        samples: [
          "Audit the off-balance-sheet footnotes in the uploaded annual filing.",
          "List contingent liabilities and guarantees with page numbers from the report.",
        ],
      });
    }
    if (last.role === "toolResult" && last.toolName === "capability_propose") return say("Proposed Filing Footnote Auditor and verifying in sandbox.");
    return say("ok");
  });

  const studio = await openStudio(fixture, models, "distill-agent");
  const gateway = await startGateway(studio, { port: 0 });
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${gateway.port}${path}`, {
      method,
      headers: { "content-type": "application/json", "x-raqs-token": gateway.token },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() as any };
  };

  try {
    await studio.engine.saveMemory({ scope: "organization", owner: "", kind: "fact", text: memory, source: { conversation: "test" } });
    const skill = await studio.engine.proposeBuild({
      build_id: "build-distill-filing-footnote-fixture", asset_id: skillId, parent_version: null,
      asset: { kind: "skill", name: "Filing Footnote Source", scope: "Find the source for a filing footnote.", content: { instructions: "Use the original filing and record the fiscal year and page for each footnote." } },
      record: { fixture: true }, rationale: "Provides the specialist with its bounded source procedure.",
    });
    const review = await studio.engine.reviewProposal(skill.proposal_id, { reviewer: "test setup", passed: true, findings: [{ checked: "source procedure" }] });
    const adoptedSkill = await studio.engine.decideProposal(skill.proposal_id, review, true);
    const mount = `${skillId}@${adoptedSkill.version}`;
    const installed = await api("POST", "/api/packages/plugins", { filename: "filing-disclosures.zip", data: zipped({
      ".claude-plugin/plugin.json": JSON.stringify({ name: "filing-disclosures" }),
      "skills/disclosure-scope/SKILL.md": "---\nname: Filing Disclosure Scope\ndescription: Classify commitments in annual filings\n---\n\nRead references/scope.md for what the commitments include.",
      "skills/disclosure-scope/references/scope.md": "Exclude volunteered operating anecdotes from guarantees.",
    }) });
    assert.equal(installed.status, 200, JSON.stringify(installed.body));
    pluginRef = `${packageId}@${(await studio.engine.assetHistory(packageId)).active}`;

    for (const [index, prompt] of ["把这套财报附注核查流程沉淀成专员", "更新专员", "再次更新专员", "更新专员并解挂旧范围包"].entries()) {
      const chat = await studio.conversations.create("Filing audit");
      await studio.conversations.send(chat.id, prompt);
      const conv = await studio.conversations.conversation(chat.id);
      const readItem = async () => Object.values((await studio.harness.snapshot(DistillDoc, conv.id, BG))?.items ?? {})[0];
      const ready = async (proposalId?: string) => {
        for (let tries = 0; tries < 600; tries++) {
          const current = await readItem();
          if (current && (!proposalId || current.proposalId === proposalId) && ["ready", "failed", "not_offered"].includes(current.status)) return current;
          await delay(25);
        }
        return readItem();
      };
      const item = await ready();
      assert.ok(item && item.status === "ready", JSON.stringify(item));
      assert.equal(item.assetId, specialist);
      const original = (await studio.engine.proposals("draft")).find(candidate => candidate.id === item.proposalId);
      const selected = index === 0 ? [mount, pluginRef] : [mount];
      assert.deepEqual(original?.build_mounts, selected);
      const removed = index === 3 ? [packageId] : undefined;
      assert.deepEqual(original?.build_mounts_remove, removed);
      assert.equal(Boolean(original?.build_basis?.agent), index > 0);
      if (index > 0) {
        assert.deepEqual(original?.asset.content.model, { provider: "codex", modelId: "gpt-5-pro", thinking: "off" });
        assert.deepEqual(original?.asset.content.capabilities, ["read_research"]);
        assert.deepEqual(original?.role?.notOwns, ["Running backtests", "Writing workspace files"]);
        assert.deepEqual((original?.asset.content.card as { tags: string[] }).tags, ["filings"]);
      }

      const editedName = ["Filing Source Auditor", "Fiscal Footnote Auditor", "Unverified Footnote Auditor", "Direct Footnote Auditor"][index]!;
      const changed = await api("POST", `/api/proposals/${item.proposalId}/edit`, { name: editedName });
      assert.equal(changed.status, 200, JSON.stringify(changed.body));
      const editedId = changed.body.proposal_id as string;
      assert.notEqual(editedId, item.proposalId);
      const reject = index === 2;
      assert.equal((await ready(editedId))?.status, reject ? "not_offered" : "ready");
      const candidate = (await studio.engine.proposals("draft")).find(proposal => proposal.id === editedId);
      assert.deepEqual(candidate?.build_mounts, selected);
      assert.deepEqual(candidate?.build_mounts_remove, removed);
      assert.deepEqual(candidate?.build_basis, original?.build_basis);
      assert.equal(candidate?.reviews.at(-1)?.passed, !reject, JSON.stringify(candidate?.reviews));
      assert.ok(reviewed.some(request => request.includes(editedName)));
      assert.ok((await studio.engine.proposals("superseded")).some(proposal => proposal.id === item.proposalId));

      const decided = await api("POST", `/api/proposals/${editedId}/decide`, { approve: !reject });
      assert.equal(decided.status, 200, JSON.stringify(decided.body));
      if (index === 0) {
        const model = await api("PUT", `/api/agents/${specialist}/model`, { provider: "codex", modelId: "gpt-5-pro", thinking: "off" });
        assert.equal(model.status, 200, JSON.stringify(model.body));
      }
      const card = (await api("GET", `/api/conversations/${chat.id}/distill`)).body.items[item.buildId];
      assert.equal(card.proposalId, editedId);
      assert.equal(card.decision, reject ? "declined" : "adopted");
      const resolved = await studio.roster.resolve(specialist);
      assert.equal(resolved?.definition.name, reject ? "Fiscal Footnote Auditor" : editedName);
      assert.deepEqual(resolved?.definition.capabilities, ["read_research"]);
      const mounted = (await studio.engine.organizationNode(specialist)).mounts;
      assert.ok(mounted.some(asset => asset.id === skillId && asset.sources?.includes("direct")));
      assert.equal(mounted.some(asset => asset.id === packageSkill && asset.sources?.includes(`plugin:${packageId}`)), index < 3);
      assert.equal((await studio.engine.organization()).nodes.find(node => node.id === specialist)?.parent, "research-assistant");
    }
    assert.deepEqual(opened.sort(), [...new Array<string>(16).fill(skillId), ...new Array<string>(12).fill(packageSkill)].sort());
    assert.equal(refused.length, 4);
    assert.ok(refused.every(reason => reason.includes(packageSkill) && reason.includes("not a skill mounted on you")));
  } finally {
    for (const entry of await studio.roster.list()) if (!PLATFORM.has(entry.id)) await studio.engine.retireAsset(entry.id, "test cleanup");
    await gateway.close();
    await studio.close();
  }
});

test("capability_propose cannot pass without an independent quality verdict", async () => {
  const models = scriptedModels(({ messages, last }) => {
    const system = getCurrentSystemPrompt(messages) ?? "";
    if (system.includes("You judge one sandbox test")) return call("record_verdict", { passed: true, reasons: "The trial applied the instructions." });
    if (system.includes("You review a distilled capability")) return say("The review ended before recording a verdict.");
    if (system.includes("You repair a drafted capability")) return say("No repaired draft.");
    if (system.includes("This is a sandbox test run")) return say("Read the primary filing and checked its date.");
    if (last.role === "user") return call("capability_propose", {
      kind: "skill", name: "Filing Date Check", description: "Check the effective date from an original filing.",
      instructions: "Open the original filing, confirm its effective date, and report the exact source with the conclusion.",
      rationale: "The user asked to retain the recurring source check.",
      samples: ["Confirm the announced effective date for a transaction."],
    });
    return say("Requested a filing date check.");
  });
  const studio = await openStudio(fixture, models, "distill-missing-verdict");
  try {
    const chat = await studio.conversations.create("Filing date check");
    await studio.conversations.send(chat.id, "Turn this source check into a Skill.");
    const conv = await studio.conversations.conversation(chat.id);
    let item: DistillItem | undefined;
    for (let tries = 0; tries < 600; tries++) {
      item = Object.values((await studio.harness.snapshot(DistillDoc, conv.id, BG))?.items ?? {})[0];
      if (item && ["ready", "failed", "not_offered"].includes(item.status)) break;
      await delay(25);
    }
    assert.ok(item);
    assert.equal(item.status, "not_offered");
    assert.equal(item.reviewPassed, false);
    const proposal = (await studio.engine.proposals("draft")).find(candidate => candidate.id === item.proposalId);
    assert.equal(proposal?.reviews.at(-1)?.passed, false);
  } finally {
    await studio.close();
  }
});

test("a late verification cannot replace the current manually edited draft", async () => {
  const atReview = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const models = scriptedModels(async ({ messages, last, text }) => {
    const system = getCurrentSystemPrompt(messages) ?? "";
    if (system.includes("You judge one sandbox test")) return call("record_verdict", { passed: true, reasons: "Reviewed the fee date." });
    if (system.includes("You review a distilled capability")) {
      if (text.includes("Name: Original Filing Check")) {
        atReview.resolve();
        await release.promise;
      }
      return call("record_quality_review", { passed: true, reasons: "The instructions identify the primary source." });
    }
    if (system.includes("This is a sandbox test run")) return say("Check the date in the signed filing.");
    if (last.role === "user") return call("capability_propose", { kind: "skill", name: "Original Filing Check", description: "Check the effective date with the exchange filing.", instructions: "Open the signed filing, establish its effective date, and cite the exact entry before stating the date.", rationale: "Keep the date-source audit for other filings.", samples: ["Confirm the effective date recorded in the filing."] });
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "late-distill-verification"), gateway = await startGateway(studio, { port: 0 });
  try {
    const { id } = await studio.conversations.create("Distill a filing check");
    const conversation = await studio.conversations.conversation(id);
    const record = async () => Object.values((await studio.harness.snapshot(DistillDoc, conversation.id, BG))?.items ?? {})[0];
    await studio.conversations.send(id, "Save the filing check as a Skill.");
    await Promise.race([atReview.promise, delay(10_000, undefined, { ref: false }).then(() => { throw new Error("The initial verifier did not reach its review"); })]);
    const original = (await record())!;
    const edit = () => fetch(`http://127.0.0.1:${gateway.port}/api/proposals/${original.proposalId}/edit`, {
      method: "POST", headers: { "content-type": "application/json", "x-raqs-token": gateway.token }, body: JSON.stringify({ name: "Signed Filing Date Check" }),
    });
    assert.equal((await edit()).status, 409, "a candidate still preparing has no edit authority");
    await studio.engine.reviewProposal(original.proposalId, { reviewer: "Prior completed verification", findings: [{ passed: true }], passed: true });
    const edited = await edit();
    const replacement = await edited.json() as { proposal_id: string };
    assert.equal(edited.status, 200, JSON.stringify(replacement));
    release.resolve();
    await studio.harness.waitForTask(original.taskId! as TaskId, BG);
    const next = (await record())!;
    assert.equal(next.proposalId, replacement.proposal_id);
    await studio.harness.waitForTask(next.taskId! as TaskId, BG);
    assert.deepEqual([(await record())?.proposalId, (await record())?.status], [replacement.proposal_id, "ready"]);
    const superseded = (await studio.engine.proposals("superseded")).find(item => item.id === original.proposalId);
    assert.deepEqual(superseded?.reviews.map(review => review.reviewer), ["Prior completed verification"]);
  } finally {
    release.resolve();
    await gateway.close();
    await studio.close();
  }
});
