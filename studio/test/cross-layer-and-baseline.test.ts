// Batch 2 Track B end-to-end tests:
// - T2-01: 3-layer org (`ROOT -> agent-lead -> agent-auditor`) cross-layer dispatch via plan_make, plan_set, work_start;
//          `gate_reports=true` blocking; non-ROOT strictly direct-only.
// - T2-02: General work unit (`mode: "general"`) with 10 mounted skills + 1 handed skill: full 10 frozen in
//          `binding.mounts`, compressed first-screen catalog (`handed` first + <=4 extras), and `skill_search` +
//          `skill_read` reaching skill #10.
// - T2-03: High-value E2E composite baseline (`ROOT` cross-layer dispatches `agent-auditor` -> reads exact Skill +
//          fee ledger -> returns exact file -> downstream work Team independently reopens exact original & cross-reviews
//          -> `ROOT` commits RootAcceptance).
// - T2-04 (C7): Org mutation recovery (`gate_reports=true` & moving agent out of structure) after Plan created
//          (Step 1 delivered), while Step 2 Work paused & Step 3 auto-dispatch pending -> Step 1 preserved, Step 2
//          admission & paused resume refused, Step 3 auto-dispatch blocks cleanly without looping, coordinator repairs
//          Plan & completes.
// - T2-05 (C5): Cancel vs finish/accept first-committer-wins (Work finish-first refuses cancel; Work cancel-first blocks
//          late receipt without waking coordinator; Plan accept-first refuses late plan_control(cancel)/pause; Plan
//          cancel-first refuses late acceptRoot).

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { BindingDoc, conversationId } from "../src/agent/documents.ts";
import { currentAcceptance, PlanDoc, taskStatus } from "../src/agent/plan.ts";
import { readWorkResultPublication, WorkDoc } from "../src/agent/work.ts";
import { ROOT } from "../src/agents/organization.ts";
import type { JsonObject } from "../src/engine/client.ts";
import { organizationChanges } from "../src/shared/learning.ts";
import { call, type Fixture, openStudio, proposeBuild, retireTestAgents, say, scriptedModels, startEngine } from "./support.ts";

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
    .map((message) => [typeof message.content === "string" ? message.content : "", ...Object.values((message as { sections?: Record<string, string> }).sections ?? {})].join("\n"))
    .join("\n");

const skillCatalogs = (messages: readonly Message[]) =>
  messages
    .filter((message) => message.role === "system" && typeof message.content === "string" && message.content.includes("[Skills mounted"))
    .map((message) => (message.content as string).slice((message.content as string).indexOf("[Skills mounted")));

const fileRefs = (text: string) => [...new Set([...text.matchAll(/work:[0-9]+\/u[0-9]+@[0-9]+#file=[0-9]+/g)].map((match) => match[0]))];

async function until<T>(read: () => Promise<T | undefined>, label: string, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await delay(25);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function adoptAsset(
  studio: Awaited<ReturnType<typeof openStudio>>,
  assetId: string,
  asset: JsonObject,
  parentVersion: string | null = null,
) {
  const proposal = await proposeBuild(studio.engine, {
    build_id: `build-${assetId}-${parentVersion ? parentVersion.slice(0, 8) : "v1"}`,
    asset_id: assetId,
    asset,
    record: { fixture: true },
    rationale: `Seed ${assetId} for test`,
    parent_version: parentVersion,
  });
  const review = await studio.engine.reviewProposal(proposal.proposal_id, {
    reviewer: "test operator",
    findings: [{ checked: "content" }],
    passed: true,
  });
  await studio.engine.decideProposal(proposal.proposal_id, review, true);
}

const agentAsset = (name: string, owns: string[], notOwns: string[], capabilities: string[], instructions: string): JsonObject => ({
  kind: "agent",
  name,
  scope: owns[0] ?? name,
  content: {
    role: { owns, notOwns },
    instructions,
    capabilities,
    card: { summary: owns[0] ?? name, tags: ["test"] },
    samples: ["Run check", "Summarize result"],
  },
});

// ---------------------------------------------------------------------------
// T2-01: 3-layer cross-layer dispatch + gate_reports + non-ROOT direct-only
// ---------------------------------------------------------------------------
test("T2-01: ROOT dispatches cross-layer ungated specialists via plan_make, plan_set, and work_start; gate_reports blocks bypass; non-ROOT stays direct-only", { timeout: 60_000 }, async () => {
  const plannerBriefs: string[] = [];
  const plannerErrors: string[] = [];
  const rootToolErrors: string[] = [];
  const leadToolErrors: string[] = [];

  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    // Planner runs
    if (system.includes("You plan work for the agent that called you")) {
      if (last.role === "user") {
        plannerBriefs.push(text);
        if (text.includes("gated bypass check")) {
          // Try proposing the gated descendant directly first.
          return call("plan_propose", {
            goal: "Audit gated fee schedule",
            steps: [{ id: "audit", title: "Audit fees directly", assignee: { kind: "agent", agent: "agent-auditor" } }],
            rationale: "Attempt direct gated dispatch.",
          });
        }
        return call("plan_propose", {
          goal: "Cross-layer fee audit",
          steps: [
            { id: "audit", title: "Audit desk fee schedule", assignee: { kind: "agent", agent: "agent-auditor" }, deliverable: "Verified fee findings" },
            { id: "summarize", title: "Summarize audit", depends_on: ["audit"], assignee: { kind: "self" }, deliverable: "Final summary" },
          ],
          rationale: "Focused single-leaf audit goes directly to cross-layer Fee Auditor.",
        });
      }
      if (last.role === "toolResult" && last.isError) {
        plannerErrors.push(text);
        // After gated refusal, re-propose via the gating manager `agent-lead`.
        return call("plan_propose", {
          goal: "Audit gated fee schedule",
          steps: [{ id: "audit", title: "Run fee audit through Research Lead", assignee: { kind: "agent", agent: "agent-lead" } }],
          rationale: "Research Lead gates its reports, so route through agent-lead.",
        });
      }
      return say("Plan handed in.");
    }

    // Work units
    if (/You are work unit u\d+/.test(system)) {
      if (system.includes("You audit trading fees")) return say("Audited: 12 bps per side confirmed by Fee Auditor.");
      return say("Completed by Research Lead.");
    }

    // Non-ROOT conversation acting as Research Lead
    if (system.includes("You lead the desk research subtree")) {
      if (last.role === "toolResult" && last.isError) {
        leadToolErrors.push(text);
        return say("Refused.");
      }
      if (last.role === "user" && text === "Lead plan deep") {
        return call("plan_set", {
          goal: "Try non-root cross-layer plan",
          steps: [{ id: "deep", title: "Run deep check", assignee: { kind: "agent", agent: "agent-deep" } }],
        });
      }
      if (last.role === "user" && text === "Lead start deep") {
        return call("work_start", { title: "Deep check", objective: "Run deep check directly.", agent: "agent-deep" });
      }
      return say("Lead ready.");
    }

    // ROOT conversation
    if (last.role === "toolResult" && last.isError) {
      rootToolErrors.push(text);
      return say("Refused.");
    }
    if (last.role === "toolResult") return say("Done.");
    if (last.role === "user" && text === "Plan cross-layer audit") {
      return call("plan_make", { goal: "Cross-layer fee audit", request: "Have Fee Auditor perform a focused single-leaf fee audit, then summarize." });
    }
    if (last.role === "user" && text === "Start cross-layer audit") {
      return call("work_start", { title: "Fee audit", objective: "Audit the desk fee schedule.", plan: "p1", step: "audit", agent: "agent-auditor" });
    }
    if (last.role === "user" && text === "Set direct plan to auditor") {
      return call("plan_set", {
        goal: "Direct fee check",
        steps: [{ id: "audit", title: "Direct audit", assignee: { kind: "agent", agent: "agent-auditor" } }],
      });
    }
    if (last.role === "user" && text === "Start gated auditor directly") {
      return call("work_start", { title: "Bypass gate", objective: "Audit fees directly.", agent: "agent-auditor" });
    }
    if (last.role === "user" && text === "Plan gated bypass check") {
      return call("plan_make", { goal: "Audit gated fee schedule", request: "Run gated bypass check on fees." });
    }
    if (last.role === "user" && text === "Start gating lead") {
      return call("work_start", { title: "Lead fee audit", objective: "Coordinate fee audit.", agent: "agent-lead" });
    }
    return say("Acknowledged.");
  });

  const studio = await openStudio(fixture, models, "t2-01-cross-layer");
  try {
    await adoptAsset(studio, "agent-lead", agentAsset("Research Lead", ["Coordinating desk research"], ["Direct data downloads"], ["research", "delegate"], "You lead the desk research subtree."));
    await adoptAsset(studio, "agent-auditor", agentAsset("Fee Auditor", ["Auditing trading fee schedules"], ["Portfolio optimization"], ["read_research"], "You audit trading fees with exact citations."));
    await adoptAsset(studio, "agent-mid", agentAsset("Subteam Lead", ["Managing subteam checks"], ["Final sign-off"], ["read_research", "delegate"], "You coordinate subteam checks."));
    await adoptAsset(studio, "agent-deep", agentAsset("Deep Leaf", ["Running narrow leaf checks"], ["Delegation"], ["read_research"], "You run narrow leaf checks."));

    // Build hierarchy: ROOT -> agent-lead -> { agent-auditor, agent-mid -> agent-deep }
    const initial = await studio.engine.organization();
    await studio.engine.editOrganization(
      {
        nodes: {
          ...initial.tree.nodes,
          "agent-lead": { ...initial.tree.nodes["agent-lead"]!, parent: ROOT },
          "agent-auditor": { ...initial.tree.nodes["agent-auditor"]!, parent: "agent-lead", handoff: { brief: "Fee ledger path", returns: "Verified bps per side" } },
          "agent-mid": { ...initial.tree.nodes["agent-mid"]!, parent: "agent-lead" },
          "agent-deep": { ...initial.tree.nodes["agent-deep"]!, parent: "agent-mid" },
        },
      },
      initial.version,
      "Set up 4-layer hierarchy",
    );

    // 1. ROOT sees agent-auditor as an ungated cross-layer dispatch target.
    const rootView = await studio.engine.organizationNode(ROOT);
    const auditorTarget = rootView.dispatchable?.find((t) => t.id === "agent-auditor");
    assert.ok(auditorTarget, "ROOT dispatchable includes cross-layer agent-auditor");
    assert.equal(auditorTarget.direct, false);
    assert.equal(auditorTarget.parent, "agent-lead");
    assert.deepEqual(auditorTarget.path, [ROOT, "agent-lead", "agent-auditor"]);

    // 2. Non-ROOT (`agent-lead`) sees ONLY direct reports (agent-auditor, agent-mid) and NEVER agent-deep.
    const leadView = await studio.engine.organizationNode("agent-lead");
    assert.ok(leadView.dispatchable?.some((t) => t.id === "agent-mid" && t.direct));
    assert.ok(!leadView.dispatchable?.some((t) => t.id === "agent-deep"), "non-ROOT cannot cross-layer dispatch grandchild");

    const leadChat = await studio.conversations.create("Lead chat", { agent: "agent-lead" });
    await studio.conversations.send(leadChat.id, "Lead plan deep");
    await studio.harness.waitForIdle(BG);
    assert.match(leadToolErrors.at(-1) ?? "", /agent-deep is not one of your reports/);
    await studio.conversations.send(leadChat.id, "Lead start deep");
    await studio.harness.waitForIdle(BG);
    assert.match(leadToolErrors.at(-1) ?? "", /does not report to you/);

    // 3. ROOT cross-layer dispatch via plan_make -> work_start succeeds cleanly.
    const { id } = await studio.conversations.create("ROOT cross-layer");
    const rootConvId = conversationId(id)!;
    await studio.conversations.send(id, "Plan cross-layer audit");
    await studio.harness.waitForIdle(BG);
    assert.match(plannerBriefs[0] ?? "", /Cross-layer specialists/);
    assert.match(plannerBriefs[0] ?? "", /agent-auditor \(Fee Auditor, via Research Lead/);
    const p1 = (await studio.harness.snapshot(PlanDoc, rootConvId, BG))?.plans.p1;
    assert.deepEqual(p1?.steps[0]?.assignee, { kind: "agent", agent: "agent-auditor" });

    await studio.conversations.send(id, "Start cross-layer audit");
    const u1 = await until(async () => {
      const unit = (await studio.harness.snapshot(WorkDoc, rootConvId, BG))?.units.u1;
      return unit?.status === "done" ? unit : undefined;
    }, "cross-layer agent-auditor unit to settle");
    await studio.harness.waitForIdle(BG);
    assert.equal(u1.agent?.id, "agent-auditor");
    assert.match(u1.summary ?? "", /12 bps per side confirmed by Fee Auditor/);

    // 4. Enable `gate_reports = true` on `agent-lead` -> structure change & blocks direct bypass.
    const beforeGate = await studio.engine.organization();
    const gatedTree = {
      nodes: {
        ...beforeGate.tree.nodes,
        "agent-lead": { ...beforeGate.tree.nodes["agent-lead"]!, gate_reports: true },
      },
    };
    assert.equal(organizationChanges(gatedTree, beforeGate.tree).structure, true, "toggling gate_reports marks structure = true");
    await studio.engine.editOrganization(gatedTree, beforeGate.version, "Gate Research Lead's reports");

    const gatedRootView = await studio.engine.organizationNode(ROOT);
    assert.ok(!gatedRootView.dispatchable?.some((t) => t.id === "agent-auditor"), "gated descendant leaves dispatchable");
    assert.ok(gatedRootView.gated?.some((g) => g.id === "agent-auditor" && g.via === "agent-lead"), "gated descendant appears in gated via agent-lead");

    // plan_set refuses gated descendant with exact manager guidance.
    await studio.conversations.send(id, "Set direct plan to auditor");
    await studio.harness.waitForIdle(BG);
    assert.match(rootToolErrors.at(-1) ?? "", /cannot be dispatched directly because Research Lead \(agent-lead\) gates its reports; assign agent-lead instead/);

    // work_start refuses gated descendant with exact manager guidance.
    await studio.conversations.send(id, "Start gated auditor directly");
    await studio.harness.waitForIdle(BG);
    assert.match(rootToolErrors.at(-1) ?? "", /cannot be dispatched directly because Research Lead \(agent-lead\) gates its reports; assign agent-lead instead/);

    // plan_make brief announces gated subtree, refuses direct proposal, and accepts manager fallback.
    await studio.conversations.send(id, "Plan gated bypass check");
    await studio.harness.waitForIdle(BG);
    assert.match(plannerBriefs.at(-1) ?? "", /Gated subtrees/);
    assert.match(plannerErrors.at(-1) ?? "", /cannot be dispatched directly because Research Lead \(agent-lead\) gates its reports; assign agent-lead instead/);
    const p2 = (await studio.harness.snapshot(PlanDoc, rootConvId, BG))?.plans.p2;
    assert.deepEqual(p2?.steps[0]?.assignee, { kind: "agent", agent: "agent-lead" });

    // ROOT can still dispatch the gating manager `agent-lead` directly.
    await studio.conversations.send(id, "Start gating lead");
    const u2 = await until(async () => {
      const unit = (await studio.harness.snapshot(WorkDoc, rootConvId, BG))?.units.u2;
      return unit?.status === "done" ? unit : undefined;
    }, "gating manager agent-lead unit to settle");
    await studio.harness.waitForIdle(BG);
    assert.equal(u2.agent?.id, "agent-lead");
  } finally {
    await retireTestAgents(studio);
    await studio.close();
  }
});

// ---------------------------------------------------------------------------
// T2-02: General unit first-screen catalog compression + full frozen mounts
// ---------------------------------------------------------------------------
test("T2-02: general work unit freezes all 10 mounts, compresses first-screen catalog (handed first + <=4 extras), and reaches skill #10 via skill_search + skill_read", { timeout: 60_000 }, async () => {
  let firstCatalog = "";
  let searchResult = "";
  let readResult = "";

  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (/You are work unit u1/.test(system)) {
      if (last.role === "user") {
        firstCatalog = skillCatalogs(messages)[0] ?? "";
        return call("skill_search", { query: "quartzite telemetry protocol" });
      }
      if (last.role === "toolResult" && last.toolName === "skill_search") {
        searchResult = text;
        return call("skill_read", { skill: "skill-10" });
      }
      if (last.role === "toolResult" && last.toolName === "skill_read") {
        readResult = text;
        return say("Located and read skill-10 via skill_search + skill_read.");
      }
      return say("Done.");
    }
    if (last.role === "user" && text === "Run general job") {
      return call("work_start", {
        title: "General synthesis",
        objective: "Complete the general task using the handed checklist and look up specialized procedures when needed.",
        skills: ["skill-01"],
      });
    }
    if (last.role === "toolResult") return say("Started.");
    return say("Finished.");
  });

  const studio = await openStudio(fixture, models, "t2-02-general-catalog");
  try {
    for (let i = 1; i <= 10; i++) {
      const pad = String(i).padStart(2, "0");
      const scope =
        i === 10
          ? "quartzite telemetry protocol verification checklist"
          : `routine procedure number ${pad} for general desk checks`;
      const instructions =
        i === 10
          ? "SKILL_10_SECRET: Apply quartzite telemetry tolerances strictly."
          : `Routine instruction body for skill ${pad}.`;
      await adoptAsset(studio, `skill-${pad}`, {
        kind: "skill",
        name: `Desk Skill ${pad}`,
        scope,
        content: { instructions },
      });
    }

    const { id } = await studio.conversations.create("General catalog test");
    const rootConvId = conversationId(id)!;
    await studio.conversations.send(id, "Run general job");
    const u1 = await until(async () => {
      const unit = (await studio.harness.snapshot(WorkDoc, rootConvId, BG))?.units.u1;
      return unit?.status === "done" ? unit : undefined;
    }, "general unit u1 to settle");
    await studio.harness.waitForIdle(BG);

    const unitConvId = conversationId(u1.conversation)!;
    const binding = await studio.harness.snapshot(BindingDoc, unitConvId, BG);
    assert.equal(binding?.general, true, "general unit marks binding.general = true");
    assert.ok((binding?.mounts?.length ?? 0) >= 10, `all 10 mounted skills stay frozen in binding.mounts (got ${binding?.mounts?.length})`);
    for (let i = 1; i <= 10; i++) {
      const pad = String(i).padStart(2, "0");
      assert.ok(binding?.mounts?.some((ref) => ref.startsWith(`skill-${pad}@`)), `skill-${pad} frozen in binding.mounts`);
    }
    assert.ok(binding?.handed?.refs.some((ref) => ref.startsWith("skill-01@")), "handed skill-01 recorded on binding.handed");

    // Verify compressed first-screen catalog: handed skill FIRST, at most 4 extras (5 lines max), + overflow note.
    const skillLines = firstCatalog.split("\n").filter((line) => line.startsWith("- "));
    assert.match(skillLines[0] ?? "", /Desk Skill 01.*\(skill-01\) · handed to you for this work/, "handed skill always leads first-screen catalog");
    assert.ok(skillLines.length <= 5, `expected at most 1 handed + 4 general extras, got ${skillLines.length}:\n${firstCatalog}`);
    assert.match(firstCatalog, /\(\d+ more mounted skills; find them with skill_search\.\)/);

    // Verify skill_search and skill_read reach skill #10 cleanly.
    assert.match(searchResult, /skill-10/, "skill_search finds hidden skill-10");
    assert.match(readResult, /SKILL_10_SECRET/, "skill_read returns exact text of skill-10");
  } finally {
    await retireTestAgents(studio);
    await studio.close();
  }
});

// ---------------------------------------------------------------------------
// T2-03: High-value E2E composite baseline
// ---------------------------------------------------------------------------
test("T2-03: E2E composite baseline — ROOT cross-layer specialist reads Skill + fee ledger, downstream Team independently reopens exact original & cross-reviews, ROOT commits RootAcceptance", { timeout: 90_000 }, async () => {
  let ledgerPath = "";
  let adoptedFileRef = "";
  const memberOriginalReads: { member: string; ref: string; text: string }[] = [];
  let auditorReadSkill = false;
  let auditorReadLedger = false;
  let auditorWrittenPath = "";
  let reviewReceiptRef = "";
  let acceptedRoot = false;

  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);

    // Cross-layer Fee Auditor unit
    if (system.includes("You audit trading fees from the skill")) {
      if (last.role === "user") return call("skill_read", { skill: "skill-fee-audit" });
      if (last.role === "toolResult" && last.toolName === "skill_read") {
        auditorReadSkill = text.includes("FEE_AUDIT_RULE_V1");
        return call("read", { path: ledgerPath });
      }
      if (last.role === "toolResult" && last.toolName === "read" && !auditorReadLedger) {
        auditorReadLedger = text.includes("12") && text.includes("opening_auction_excluded");
        return call("write", {
          path: "audit-findings.json",
          content: JSON.stringify({ commission_bps: 12, stamp_duty_sell_bps: 5, opening_auction_excluded: true, rule: "FEE_AUDIT_RULE_V1" }),
        });
      }
      if (last.role === "toolResult" && last.toolName === "write") {
        auditorWrittenPath = /"workspace_path":"([^"]+)"/.exec(text)?.[1] ?? "";
        return call("read", { path: auditorWrittenPath });
      }
      if (last.role === "toolResult" && last.toolName === "read") {
        return call("work_return", { main: auditorWrittenPath, items: [{ id: "ledger_audit", index: 0 }] });
      }
      if (last.role === "toolResult" && last.toolName === "work_return") {
        return say("Fee audit complete: verified 12 bps commission and 5 bps sell stamp duty per FEE_AUDIT_RULE_V1.");
      }
      return say("Auditor done.");
    }

    // Independent team judge
    if (system.includes("You are the independent judge of a research team")) {
      const blocks = text.split(/(?==== e\d+ by u\d+ \(result\) ===)/);
      const winner = blocks.find((b) => b.includes("REVIEWER_A_VERIFIED"))?.match(/=== (e\d+) by/)?.[1] ?? null;
      return call("record_ranking", {
        ranking: winner ? [{ entry: winner, rank: 1, supported: "independently reopened exact audit file and verified fee math", problems: "none" }] : [],
        winner,
        reasons: "Reviewer A reopened the exact returned JSON file and verified the 12 bps fee calculation.",
      });
    }

    // Team lead
    if (system.includes("You lead a research team")) {
      if (last.role === "user" && text.startsWith("Work:")) {
        return call("team_stage", {
          members: [
            { title: "Independent Reviewer A", brief: "Reopen audit/ledger_audit via work_result and independently verify fee bps and stamp duty.", inputs: ["audit/ledger_audit"] },
            { title: "Independent Reviewer B", brief: "Reopen audit/ledger_audit via work_result and cross-check auction exclusion and slippage.", inputs: ["audit/ledger_audit"] },
          ],
        });
      }
      if (last.role === "user") return call("team_stage", {});
      if (last.role === "toolResult" && last.toolName === "team_stage") {
        return text.includes("call team_select") ? call("team_select", {}) : say("Waiting for team members.");
      }
      if (last.role === "toolResult" && last.toolName === "team_select") {
        return call("team_finish", { summary: "Both reviewers independently reopened the exact audit original and confirmed 12 bps + 5 bps stamp duty." });
      }
      if (last.role === "toolResult" && last.toolName === "team_finish") {
        return say("Team cross-review settled: verified 12 bps round-trip commission and 5 bps sell stamp duty.");
      }
      return say("Lead done.");
    }

    // Team members (general units under the team lead)
    if (system.includes("You complete one piece of work handed to you")) {
      const label = system.includes("Independent Reviewer A") ? "A" : "B";
      if (last.role === "user" && text.includes("Your brief")) {
        const ref = fileRefs(text)[0] ?? adoptedFileRef;
        return call("work_result", { unit: ref, limit: 20000 });
      }
      if (last.role === "toolResult" && last.toolName === "work_result") {
        const page = JSON.parse(text) as { evidence_ref: string; text: string };
        memberOriginalReads.push({ member: label, ref: page.evidence_ref, text: page.text });
        return say(
          label === "A"
            ? "REVIEWER_A_VERIFIED: Reopened exact audit original; confirmed commission_bps=12, stamp_duty_sell_bps=5."
            : "REVIEWER_B_VERIFIED: Reopened exact audit original; confirmed opening auction excluded.",
        );
      }
      if (last.role === "user" && text.includes("Team review stage")) {
        return call("board_read", { entries: [...text.matchAll(/e\d+/g)].map((m) => m[0]) });
      }
      if (last.role === "toolResult" && last.toolName === "board_read") {
        return say("Cross-review complete: peer claims match the exact ledger audit file.");
      }
      return say("Member finished.");
    }

    // ROOT coordinator
    if (last.role === "toolResult" && last.isError) {
      throw new Error(`Unexpected ROOT tool error in T2-03 (${last.toolName}): ${text}`);
    }
    if (last.role === "user" && text === "Run composite baseline") {
      return call("write", {
        path: "fee-ledger.json",
        content: JSON.stringify({ commission_bps: 12, stamp_duty_sell_bps: 5, opening_auction_excluded: true }),
      });
    }
    if (last.role === "toolResult" && last.toolName === "write") {
      ledgerPath = /"workspace_path":"([^"]+)"/.exec(text)?.[1] ?? "fee-ledger.json";
      return call("plan_set", {
        goal: "Audit fee ledger and cross-review findings",
        steps: [
          {
            id: "audit",
            title: "Audit desk fee ledger",
            assignee: { kind: "agent", agent: "agent-t3-auditor" },
            produces: [{ id: "ledger_audit", description: "Verified JSON fee audit findings" }],
            deliverable: "Exact JSON fee audit file",
          },
          {
            id: "review",
            title: "Independent team cross-review",
            assignee: { kind: "team", topology: "diverge" },
            inputs: { deliveries: [{ step: "audit", item: "ledger_audit", required: true, acceptance: "Contains verified commission and stamp duty bps" }] },
            deliverable: "Cross-reviewed team consensus",
          },
        ],
      });
    }
    if (last.role === "toolResult" && last.toolName === "plan_set") {
      return call("work_start", {
        plan: "p1",
        step: "audit",
        title: "Audit desk fee ledger",
        objective: `Read skill-fee-audit and ${ledgerPath}, write audit-findings.json, and return it with work_return as ledger_audit.`,
        returns: "files",
      });
    }
    if (last.role === "toolResult" && last.toolName === "work_start") return say("Dispatched cross-layer auditor.");
    if (last.role === "user" && text.includes("[Work unit u1")) {
      adoptedFileRef = fileRefs(text)[0] ?? "";
      return call("plan_deliver", {
        plan: "p1",
        step: "audit",
        status: "delivered",
        summary: "Fee Auditor verified 12 bps commission and 5 bps sell stamp duty.",
        evidence: [adoptedFileRef],
        items: [{ id: "ledger_audit", ref: adoptedFileRef, summary: "Verified fee audit JSON", accepted_for: ["review"] }],
      });
    }
    if (last.role === "toolResult" && last.toolName === "plan_deliver" && !reviewReceiptRef) {
      return call("team_start", {
        plan: "p1",
        step: "review",
        title: "Fee audit cross-review",
        question: "Independently reopen audit/ledger_audit and cross-review all fee assumptions.",
        topology: "diverge",
        kind: "work",
      });
    }
    if (last.role === "toolResult" && last.toolName === "team_start") return say("Started downstream review team.");
    if (last.role === "user" && text.includes("[Work unit u2")) {
      reviewReceiptRef = /work:\d+\/u2@\d+/.exec(text)?.[0] ?? "";
      return call("plan_deliver", {
        plan: "p1",
        step: "review",
        status: "delivered",
        summary: "Team independently reopened the exact audit file and confirmed 12 bps commission and 5 bps sell stamp duty.",
        evidence: [reviewReceiptRef],
      });
    }
    if (last.role === "toolResult" && last.toolName === "plan_deliver" && reviewReceiptRef && !acceptedRoot) {
      acceptedRoot = true;
      return fauxAssistantMessage(
        [
          fauxText("Confirmed via cross-layer audit and independent team review: 12 bps commission per side, 5 bps sell stamp duty, opening auction excluded."),
          fauxToolCall("plan_deliver", {
            plan: "p1",
            revision: 1,
            accept: {
              conclusion: "Fee ledger audited under FEE_AUDIT_RULE_V1 and independently verified by a diverge review team.",
              limitations: [],
              delivery: { kind: "answer" },
            },
          }),
        ],
        { stopReason: "toolUse" },
      );
    }
    return say("All done.");
  });

  const studio = await openStudio(fixture, models, "t2-03-composite-baseline");
  try {
    await adoptAsset(studio, "skill-fee-audit", {
      kind: "skill",
      name: "Desk Fee Audit Rule",
      scope: "auditing trading fee ledgers",
      content: { instructions: "FEE_AUDIT_RULE_V1: Always verify commission_bps, stamp_duty_sell_bps, and auction exclusion." },
    });
    await adoptAsset(studio, "agent-t3-lead", agentAsset("T3 Research Lead", ["Desk supervision"], ["Direct audit"], ["read_research", "delegate"], "You supervise desk research."));
    await adoptAsset(
      studio,
      "agent-t3-auditor",
      agentAsset("T3 Fee Auditor", ["Auditing trading fee schedules"], ["Team coordination"], ["read_research", "files"], "You audit trading fees from the skill and workspace ledger."),
    );

    const org = await studio.engine.organization();
    await studio.engine.editOrganization(
      {
        nodes: {
          ...org.tree.nodes,
          "agent-t3-lead": { ...org.tree.nodes["agent-t3-lead"]!, parent: ROOT },
          "agent-t3-auditor": { ...org.tree.nodes["agent-t3-auditor"]!, parent: "agent-t3-lead", mounts: ["skill-fee-audit"] },
        },
      },
      org.version,
      "Place T3 Fee Auditor under T3 Research Lead with fee audit skill",
    );

    const { id } = await studio.conversations.create("Composite baseline");
    const rootConvId = conversationId(id)!;
    await studio.conversations.send(id, "Run composite baseline");

    const acceptedPlan = await until(async () => {
      const plan = (await studio.harness.snapshot(PlanDoc, rootConvId, BG))?.plans.p1;
      return plan && currentAcceptance(plan) ? plan : undefined;
    }, "composite baseline RootAcceptance", 60_000);
    await studio.harness.waitForIdle(BG);

    assert.equal(auditorReadSkill, true, "Fee Auditor read skill-fee-audit");
    assert.equal(auditorReadLedger, true, "Fee Auditor read fee-ledger.json");
    assert.ok(adoptedFileRef.includes("#file=0"), "exact returned file adopted");
    assert.equal(memberOriginalReads.length, 2, "both team members independently reopened the exact original");
    for (const read of memberOriginalReads) {
      assert.equal(read.ref, adoptedFileRef, `member ${read.member} reopened exact adopted ref`);
      assert.match(read.text, /FEE_AUDIT_RULE_V1/);
    }
    const work = await studio.harness.snapshot(WorkDoc, rootConvId, BG);
    const u1Pub = await readWorkResultPublication(studio.harness, String(rootConvId), work!.units.u1!.resultRef!.entry, "u1", BG);
    assert.ok(u1Pub.skill_reads?.some((r) => r.ref.startsWith("skill-fee-audit@")), "exact skill_read receipt persisted on u1 publication");
    assert.equal(taskStatus(acceptedPlan, true, false, false), "completed");
  } finally {
    await retireTestAgents(studio);
    await studio.close();
  }
});

// ---------------------------------------------------------------------------
// T2-04 (C7): Organization mutation recovery
// ---------------------------------------------------------------------------
test("T2-04 (C7): org mutation after Plan creation preserves Step 1, refuses Step 2 admission & paused resume, cleanly blocks auto-Dispatch without looping, and recovers after Plan repair", { timeout: 75_000 }, async () => {
  let u2Started: (() => void) | undefined;
  const u2Entered = new Promise<void>((resolve) => {
    u2Started = resolve;
  });
  let step2WorkStartError = "";
  let step2SendError = "";

  const models = scriptedModels(async ({ messages, last, text, signal }) => {
    const system = systemText(messages);
    if (/You are work unit u\d+/.test(system)) {
      if (system.includes("Hold paused on Step 2")) {
        u2Started?.();
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 10_000);
          signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            resolve();
          });
        });
        return say("Late pause finish.");
      }
      return say("Completed step cleanly under authorized actor.");
    }

    if (last.role === "toolResult" && last.toolName === "work_start" && last.isError) {
      step2WorkStartError = text;
      return say("Refused start.");
    }
    if (last.role === "toolResult" && last.toolName === "work_send" && last.isError) {
      step2SendError = text;
      return say("Refused send.");
    }
    if (last.role === "toolResult" && last.isError) {
      throw new Error(`Unexpected ROOT tool error in T2-04 (${last.toolName}): ${text}`);
    }
    if (last.role === "toolResult") return say("Recorded.");

    if (last.role === "user" && text === "Setup C7 plan") {
      return call("plan_set", {
        goal: "Recover cleanly from organization change",
        steps: [
          { id: "s1", title: "Step 1 baseline check", assignee: { kind: "agent", agent: "agent-t4-lead" } },
          { id: "s2", title: "Step 2 auditor check", depends_on: ["s1"], assignee: { kind: "agent", agent: "agent-t4-auditor" } },
          {
            id: "s3",
            title: "Step 3 auto-dispatched auditor check",
            depends_on: ["s1"],
            assignee: { kind: "agent", agent: "agent-t4-auditor" },
            dispatch: { objective: "Auto-dispatch audit check." },
          },
        ],
      });
    }
    if (last.role === "user" && text === "Start s1") {
      return call("work_start", { plan: "p1", step: "s1", title: "Step 1", objective: "Run step 1." });
    }
    if (last.role === "user" && text === "Deliver s1") {
      return call("plan_deliver", { plan: "p1", step: "s1", status: "delivered", summary: "Step 1 delivered.", evidence: ["u1"] });
    }
    if (last.role === "user" && text === "Start s2") {
      return call("work_start", { plan: "p1", step: "s2", title: "Hold paused on Step 2", objective: "Hold paused on Step 2 until org changes." });
    }
    if (last.role === "user" && text.startsWith("Try work_send ")) {
      return call("work_send", { unit: text.slice("Try work_send ".length).trim(), message: "Try resuming after gate." });
    }
    if (last.role === "user" && text === "Try direct work_start s3") {
      return call("work_start", { plan: "p1", step: "s3", title: "Retry s3", objective: "Try starting s3 directly." });
    }
    if (last.role === "user" && text.startsWith("Repair plan ")) {
      const issue = text.slice("Repair plan ".length).trim();
      return call("plan_set", {
        plan: "p1",
        repair: { issue, why: "Fee Auditor is no longer authorized; reassign remaining step to Research Lead and remove s3." },
        goal: "Recover cleanly from organization change",
        restart: ["s2", "s3"],
        steps: [
          { id: "s1", title: "Step 1 baseline check", assignee: { kind: "agent", agent: "agent-t4-lead" } },
          { id: "s2", title: "Step 2 via Research Lead", depends_on: ["s1"], assignee: { kind: "agent", agent: "agent-t4-lead" } },
        ],
      });
    }
    if (last.role === "user" && text === "Start repaired s2") {
      return call("work_start", { plan: "p1", step: "s2", title: "Repaired step 2", objective: "Run repaired step 2 under Research Lead." });
    }
    if (last.role === "user" && text.startsWith("Deliver repaired s2 ")) {
      const ref = text.slice("Deliver repaired s2 ".length).trim();
      return call("plan_deliver", { plan: "p1", step: "s2", status: "delivered", summary: "Repaired step 2 delivered.", evidence: [ref] });
    }
    if (last.role === "user" && text === "Accept repaired plan") {
      return fauxAssistantMessage(
        [
          fauxText("Completed both steps after adapting to the organization gate."),
          fauxToolCall("plan_deliver", {
            plan: "p1",
            revision: 2,
            accept: { conclusion: "Recovered cleanly from organization change and completed.", limitations: [], delivery: { kind: "answer" } },
          }),
        ],
        { stopReason: "toolUse" },
      );
    }
    return say("Noted.");
  });

  const studio = await openStudio(fixture, models, "t2-04-c7-recovery");
  try {
    await adoptAsset(studio, "agent-t4-lead", agentAsset("T4 Research Lead", ["Desk research lead"], ["None"], ["read_research", "delegate"], "You are T4 Research Lead."));
    await adoptAsset(studio, "agent-t4-auditor", agentAsset("T4 Fee Auditor", ["Auditing fees"], ["None"], ["read_research"], "You are T4 Fee Auditor."));
    const org0 = await studio.engine.organization();
    await studio.engine.editOrganization(
      {
        nodes: {
          ...org0.tree.nodes,
          "agent-t4-lead": { ...org0.tree.nodes["agent-t4-lead"]!, parent: ROOT },
          "agent-t4-auditor": { ...org0.tree.nodes["agent-t4-auditor"]!, parent: "agent-t4-lead" },
        },
      },
      org0.version,
      "Hierarchy for C7 test",
    );

    const { id } = await studio.conversations.create("C7 recovery");
    const conv = await studio.conversations.conversation(id);
    const owner = conv.id;

    // Create plan, execute & deliver Step 1.
    await studio.conversations.send(id, "Setup C7 plan");
    await studio.harness.waitForIdle(BG);
    await studio.conversations.send(id, "Start s1");
    await until(async () => ((await studio.harness.snapshot(WorkDoc, owner, BG))?.units.u1?.status === "done" ? true : undefined), "u1 done");
    await studio.harness.waitForIdle(BG);

    await studio.conversations.send(id, "Deliver s1");
    await until(async () => ((await studio.harness.snapshot(PlanDoc, owner, BG))?.plans.p1?.steps.find((s) => s.id === "s1")?.status === "delivered" ? true : undefined), "s1 delivered");
    await studio.harness.waitForIdle(BG);

    // Start s2 (under agent-t4-auditor), wait until u2 enters model, then pause u2.
    await studio.conversations.send(id, "Start s2");
    await u2Entered;
    const u2Name = await until(async () => {
      const units = (await studio.harness.snapshot(WorkDoc, owner, BG))?.units ?? {};
      return Object.entries(units).find(([, u]) => u.step === "s2")?.[0];
    }, "u2 name");
    await studio.extensions.work.stop(studio.harness, conv, u2Name, "pause", BG, "user");
    const pausedU2 = await until(async () => {
      const u = (await studio.harness.snapshot(WorkDoc, owner, BG))?.units[u2Name];
      return u?.status === "paused" ? u : undefined;
    }, "u2 paused");
    assert.equal(pausedU2.status, "paused");

    // Mutate organization: gate `agent-t4-lead`!
    const org1 = await studio.engine.organization();
    await studio.engine.editOrganization(
      { nodes: { ...org1.tree.nodes, "agent-t4-lead": { ...org1.tree.nodes["agent-t4-lead"]!, gate_reports: true } } },
      org1.version,
      "Gate T4 Research Lead mid-plan",
    );

    // 1. Step 1 remains delivered and preserved.
    const planAfterGate = (await studio.harness.snapshot(PlanDoc, owner, BG))!.plans.p1!;
    assert.equal(planAfterGate.steps.find((s) => s.id === "s1")?.status, "delivered");

    // 2. Resuming paused u2 via host controls OR work_send is REFUSED.
    await assert.rejects(
      () => studio.extensions.work.resume(studio.harness, conv, u2Name, BG),
      /cannot be dispatched directly because T4 Research Lead \(agent-t4-lead\) gates its reports/,
    );
    await studio.conversations.send(id, `Try work_send ${u2Name}`);
    await studio.harness.waitForIdle(BG);
    assert.match(step2SendError, /cannot be dispatched directly because T4 Research Lead \(agent-t4-lead\) gates its reports/);
    assert.equal((await studio.harness.snapshot(WorkDoc, owner, BG))!.units[u2Name]!.status, "paused", "s2 unit stays paused after refused resume");

    // 3. Move agent-t4-auditor out of structure -> auto-Dispatch cleanly marks s3 `blocked` + `method_blocked` without looping.
    const org2 = await studio.engine.organization();
    await studio.engine.editOrganization(
      {
        nodes: {
          ...org2.tree.nodes,
          "agent-t4-auditor": { ...org2.tree.nodes["agent-t4-auditor"]!, parent: null, handoff: null },
        },
      },
      org2.version,
      "Move T4 Fee Auditor out of structure",
    );

    await studio.harness.commit(async (tx) => {
      const plan = (await tx.doc(PlanDoc, owner)).plans.p1!;
      const s3 = plan.steps.find((s) => s.id === "s3")!;
      s3.status = "pending";
      const work = await tx.doc(WorkDoc, owner);
      for (const unit of Object.values(work.units)) {
        if (unit.step === "s3") unit.status = "discarded";
      }
      await studio.extensions.work.wakePlan(tx, owner, plan);
    }, BG);

    const blockedS3 = await until(async () => {
      const plan = (await studio.harness.snapshot(PlanDoc, owner, BG))?.plans.p1;
      const step = plan?.steps.find((s) => s.id === "s3");
      const issue = Object.values(plan?.issues ?? {}).find((item) => item.step === "s3" && item.reason === "method_blocked");
      return step?.status === "blocked" && issue ? { step, issue } : undefined;
    }, "auto-Dispatch to cleanly block s3 on org revocation");
    assert.match(blockedS3.issue.summary, /out of the organization's structure/);
    await studio.harness.waitForIdle(BG);

    // Direct work_start on s3 is also refused with out-of-structure message.
    await studio.conversations.send(id, "Try direct work_start s3");
    await studio.harness.waitForIdle(BG);
    assert.match(step2WorkStartError, /out of the organization's structure/);

    // 4. Coordinator repairs Plan via `plan_set` repair (re-assigning s2 to agent-t4-lead, dropping s3), Step 1 stays delivered, s2 runs and finishes, ROOT accepts!
    await studio.conversations.send(id, `Repair plan ${blockedS3.issue.id}`);
    await studio.harness.waitForIdle(BG);
    const repaired = (await studio.harness.snapshot(PlanDoc, owner, BG))!.plans.p1!;
    assert.equal(repaired.steps.find((s) => s.id === "s1")?.status, "delivered", "Step 1 stays delivered across repair");
    assert.equal((await studio.harness.snapshot(WorkDoc, owner, BG))!.units[u2Name]!.status, "discarded", "old paused s2 unit discarded on repair");

    await studio.conversations.send(id, "Start repaired s2");
    const repairedUnitEntry = await until(async () => {
      const units = (await studio.harness.snapshot(WorkDoc, owner, BG))?.units ?? {};
      return Object.entries(units).find(([, u]) => u.plan === "p1" && u.step === "s2" && u.agent?.id === "agent-t4-lead" && u.status === "done");
    }, "repaired s2 unit under agent-t4-lead to finish");
    await studio.harness.waitForIdle(BG);
    const s2Ref = `work:${owner}/${repairedUnitEntry[0]}@${repairedUnitEntry[1].resultRef!.entry}`;

    await studio.conversations.send(id, `Deliver repaired s2 ${s2Ref}`);
    await studio.harness.waitForIdle(BG);
    await studio.conversations.send(id, "Accept repaired plan");
    await studio.harness.waitForIdle(BG);

    const finalPlan = (await studio.harness.snapshot(PlanDoc, owner, BG))!.plans.p1!;
    assert.equal(taskStatus(finalPlan, true, false, false), "completed");
  } finally {
    await retireTestAgents(studio);
    await studio.close();
  }
});

// ---------------------------------------------------------------------------
// T2-05 (C5): First-committer-wins cancel vs finish/accept race
// ---------------------------------------------------------------------------
test("T2-05 (C5): first-committer-wins for Work finish-vs-cancel and Plan accept-vs-cancel", { timeout: 60_000 }, async () => {
  let releaseSlowUnit: (() => void) | undefined;
  let slowUnitEntered: (() => void) | undefined;
  const slowEntered = new Promise<void>((resolve) => {
    slowUnitEntered = resolve;
  });
  let controlError = "";
  let lateAcceptError = "";

  const models = scriptedModels(async ({ messages, last, text }) => {
    const system = systemText(messages);
    if (/You are work unit u\d+/.test(system)) {
      if (system.includes("Slow race unit")) {
        slowUnitEntered?.();
        await new Promise<void>((resolve) => {
          releaseSlowUnit = resolve;
        });
        return say("LATE_RACE_ANSWER_MUST_BE_BLOCKED");
      }
      return say("Fast unit finished cleanly.");
    }

    if (last.role === "toolResult" && last.toolName === "plan_control" && last.isError) {
      controlError = text;
      return say("Control refused.");
    }
    if (last.role === "toolResult" && last.toolName === "plan_deliver" && last.isError) {
      lateAcceptError = text;
      return say("Late accept refused.");
    }
    if (last.role === "toolResult") return say("Ok.");

    if (last.role === "user" && text === "Start fast unit") {
      return call("work_start", { title: "Fast unit", objective: "Finish immediately." });
    }
    if (last.role === "user" && text === "Start slow unit") {
      return call("work_start", { title: "Slow race unit", objective: "Finish slowly for race test." });
    }
    if (last.role === "user" && text === "Accept p1") {
      return fauxAssistantMessage(
        [
          fauxText("Fast unit verified and accepted."),
          fauxToolCall("plan_deliver", {
            plan: "p1",
            revision: 1,
            accept: { conclusion: "Fast unit completed.", limitations: [], delivery: { kind: "answer" } },
          }),
        ],
        { stopReason: "toolUse" },
      );
    }
    if (last.role === "user" && text === "Cancel p1") {
      return call("plan_control", { plan: "p1", action: "cancel" });
    }
    if (last.role === "user" && text === "Pause p1") {
      return call("plan_control", { plan: "p1", action: "pause" });
    }
    if (last.role === "user" && text === "Make p3") {
      return call("plan_set", { goal: "Cancel-first plan", steps: [{ id: "step1", title: "Step 1", assignee: { kind: "self" } }] });
    }
    if (last.role === "user" && text === "Deliver p3") {
      return call("plan_deliver", { plan: "p3", step: "step1", status: "delivered", summary: "Delivered p3 step.", evidence: ["u1"] });
    }
    if (last.role === "user" && text === "Cancel p3") {
      return call("plan_control", { plan: "p3", action: "cancel" });
    }
    if (last.role === "user" && text === "Late accept p3") {
      return fauxAssistantMessage(
        [
          fauxText("Trying to accept a cancelled plan."),
          fauxToolCall("plan_deliver", {
            plan: "p3",
            revision: 1,
            accept: { conclusion: "Should be refused.", limitations: [], delivery: { kind: "answer" } },
          }),
        ],
        { stopReason: "toolUse" },
      );
    }
    return say("Done.");
  });

  const studio = await openStudio(fixture, models, "t2-05-c5-race");
  try {
    const { id } = await studio.conversations.create("C5 race test");
    const conv = await studio.conversations.conversation(id);
    const owner = conv.id;

    // 1. Work finish-first refuses cancel.
    await studio.conversations.send(id, "Start fast unit");
    const u1 = await until(async () => {
      const u = (await studio.harness.snapshot(WorkDoc, owner, BG))?.units.u1;
      return u?.status === "done" ? u : undefined;
    }, "u1 finish");
    await studio.harness.waitForIdle(BG);
    await assert.rejects(() => studio.extensions.work.stop(studio.harness, conv, "u1", "cancel", BG), /already finished/);
    assert.equal((await studio.harness.snapshot(WorkDoc, owner, BG))!.units.u1!.status, "done");
    assert.equal((await studio.harness.snapshot(WorkDoc, owner, BG))!.units.u1!.resultRef?.entry, u1.resultRef?.entry);

    // 2. Plan accept-first refuses late plan_control(cancel) and plan_control(pause).
    await studio.conversations.send(id, "Accept p1");
    await studio.harness.waitForIdle(BG);
    assert.ok(currentAcceptance((await studio.harness.snapshot(PlanDoc, owner, BG))!.plans.p1!), "p1 accepted");
    await studio.conversations.send(id, "Cancel p1");
    await studio.harness.waitForIdle(BG);
    assert.match(controlError, /Plan p1 is already accepted and completed; its accepted delivery stands\./);
    controlError = "";
    await studio.conversations.send(id, "Pause p1");
    await studio.harness.waitForIdle(BG);
    assert.match(controlError, /Plan p1 is already accepted and completed; its accepted delivery stands\./);
    assert.equal((await studio.harness.snapshot(PlanDoc, owner, BG))!.plans.p1!.state, "active");

    // 3. Work cancel-first blocks late receipt without waking coordinator.
    await studio.conversations.send(id, "Start slow unit");
    await slowEntered;
    const reportsBeforeCancel = (await conv.context(BG)).entries.filter((e) => e.kind === "raqs.work-report").length;
    // Start cancel commit BEFORE releasing slow unit's answer, so cancel commits control="cancel" first!
    const stopping = studio.extensions.work.stop(studio.harness, conv, "u2", "cancel", BG, "user");
    await until(async () => ((await studio.harness.snapshot(WorkDoc, owner, BG))?.units.u2?.control === "cancel" ? true : undefined), "u2 cancel control committed");
    // Now release the late model response so it races after cancel has already won.
    releaseSlowUnit?.();
    await stopping;
    await studio.harness.waitForIdle(BG);
    const u2After = (await studio.harness.snapshot(WorkDoc, owner, BG))!.units.u2!;
    assert.equal(u2After.status, "stopped", "cancel-first keeps u2 stopped");
    assert.doesNotMatch(u2After.summary ?? "", /LATE_RACE_ANSWER_MUST_BE_BLOCKED/, "late answer must not overwrite summary");
    const entriesAfterCancel = (await conv.context(BG)).entries;
    const reportsAfterCancel = entriesAfterCancel.filter((e) => e.kind === "raqs.work-report").length;
    assert.equal(reportsAfterCancel, reportsBeforeCancel, "cancel-first must not wake coordinator with a work-report");
    assert.ok(
      !entriesAfterCancel.some((e) => e.kind === "raqs.work-result" && !(e.data as { superseded?: boolean }).superseded && JSON.stringify(e.data).includes("LATE_RACE_ANSWER_MUST_BE_BLOCKED")),
      "late race answer is never published as a non-superseded work-result",
    );

    // 4. Plan cancel-first refuses late acceptRoot.
    await studio.conversations.send(id, "Make p3");
    await studio.harness.waitForIdle(BG);
    await studio.conversations.send(id, "Deliver p3");
    await studio.harness.waitForIdle(BG);
    await studio.conversations.send(id, "Cancel p3");
    await studio.harness.waitForIdle(BG);
    assert.equal((await studio.harness.snapshot(PlanDoc, owner, BG))!.plans.p3!.state, "cancelled");
    await studio.conversations.send(id, "Late accept p3");
    await studio.harness.waitForIdle(BG);
    assert.match(lateAcceptError, /active Plan revision changed/);
    assert.equal(currentAcceptance((await studio.harness.snapshot(PlanDoc, owner, BG))!.plans.p3!), undefined);
  } finally {
    await studio.close();
  }
});

test("T2-02b: nested general worker honors parent's explicitly handed older Skill version over newly adopted org version across catalog, search, read and work_facts", async () => {
  let v1 = "";
  let v2 = "";
  const nestedCatalogs: string[] = [];
  let nestedSearchText = "";
  let nestedReadByIdText = "";
  let nestedReadV2Error = "";

  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);

    // Nested child general worker ("Nested fee worker")
    if (system.includes('You are work unit') && system.includes('"Nested fee worker"')) {
      if (last.role === "user") {
        nestedCatalogs.push(...skillCatalogs(messages));
        return call("skill_search", { query: "minimum commission fee" });
      }
      if (last.role === "toolResult" && last.toolName === "skill_search") {
        nestedSearchText = text;
        return call("skill_read", { skill: "skill-fee-ver" });
      }
      if (last.role === "toolResult" && last.toolName === "skill_read" && !nestedReadByIdText) {
        assert.equal(last.isError, false, text);
        nestedReadByIdText = text;
        return call("skill_read", { skill: `skill-fee-ver@${v2}` });
      }
      if (last.role === "toolResult" && last.toolName === "skill_read" && nestedReadByIdText) {
        assert.equal(last.isError, true, "Reading unmounted org v2 ref must be refused");
        nestedReadV2Error = text;
        return say("Nested worker verified FEE_POLICY_V1 and confirmed v2 was refused.");
      }
      return say("Nested worker done.");
    }

    // Parent general worker ("Parent fee coordinator")
    if (system.includes('You are work unit') && system.includes('"Parent fee coordinator"')) {
      if (last.role === "toolResult" && last.isError) {
        throw new Error(`Parent worker tool error (${last.toolName}): ${text}`);
      }
      if (last.role === "user" && text.includes("Wait for child handoff instruction")) {
        return say("Parent ready with frozen v1.");
      }
      if (last.role === "user" && text.includes("Delegate fee check")) {
        return call("work_start", {
          title: "Nested fee worker",
          objective: "Search and read skill-fee-ver by ID, and verify v2 is not mounted.",
          skills: ["skill-fee-ver"],
        });
      }
      if (last.role === "toolResult" && last.toolName === "work_start") {
        return say("Started nested fee worker with handed skill-fee-ver.");
      }
      if (last.role === "user" && text.includes("[Work unit u1")) {
        return say("Parent confirmed nested worker finished with FEE_POLICY_V1.");
      }
      return say("Parent done.");
    }

    // ROOT coordinator
    if (last.role === "toolResult" && last.isError) {
      throw new Error(`ROOT tool error (${last.toolName}): ${text}`);
    }
    if (last.role === "user" && text === "Start parent work") {
      return call("work_start", {
        title: "Parent fee coordinator",
        objective: "Wait for child handoff instruction.",
      });
    }
    if (last.role === "user" && text === "Delegate to nested general worker") {
      return call("work_send", {
        unit: "u1",
        message: "Delegate fee check to a nested general worker and explicitly hand along skill-fee-ver.",
      });
    }
    return say("Done.");
  });

  const studio = await openStudio(fixture, models, "t2-02b-nested-skill-version");
  try {
    // 1. Adopt skill-fee-ver v1 and start parent Work u1 so u1 freezes v1.
    await adoptAsset(studio, "skill-fee-ver", {
      kind: "skill",
      name: "Fee Policy Versioned",
      scope: "minimum commission fee schedule verification",
      content: { instructions: "FEE_POLICY_V1: minimum commission is RMB 5.00." },
    });
    v1 = (await studio.engine.assets("skill")).find((item) => item.id === "skill-fee-ver")!.version;
    assert.ok(v1, "v1 adopted");

    const { id } = await studio.conversations.create("Nested skill version test", { autoTitle: false });
    const rootConvId = conversationId(id)!;
    await studio.conversations.send(id, "Start parent work");
    const parentUnit = await until(async () => {
      const unit = (await studio.harness.snapshot(WorkDoc, rootConvId, BG))?.units.u1;
      return unit?.status === "done" ? unit : undefined;
    }, "parent work u1 settled");
    await studio.harness.waitForIdle(BG);

    const parentConvId = conversationId(parentUnit.conversation)!;
    const parentBinding = (await studio.harness.snapshot(BindingDoc, parentConvId, BG))!;
    assert.ok(parentBinding.mounts?.includes(`skill-fee-ver@${v1}`), "parent unit froze v1");

    // 2. User adopts v2 in the workspace AFTER parent u1 already froze v1.
    await adoptAsset(
      studio,
      "skill-fee-ver",
      {
        kind: "skill",
        name: "Fee Policy Versioned",
        scope: "minimum commission fee schedule verification",
        content: { instructions: "FEE_POLICY_V2: minimum commission is RMB 99.00." },
      },
      v1,
    );
    v2 = (await studio.engine.assets("skill")).find((item) => item.id === "skill-fee-ver")!.version;
    assert.notEqual(v2, v1, "v2 must be a distinct active version");
    const rootOrgView = await studio.engine.organizationNode(ROOT);
    assert.ok(rootOrgView.mounts.some((card) => card.ref === `skill-fee-ver@${v2}`), "org now points to v2");

    // 3. Parent u1 delegates to nested general worker, explicitly handing along skill-fee-ver (at u1's frozen v1).
    await studio.conversations.send(id, "Delegate to nested general worker");
    const nestedUnit = await until(async () => {
      const unit = (await studio.harness.snapshot(WorkDoc, parentConvId, BG))?.units.u1;
      return unit?.status === "done" ? unit : undefined;
    }, "nested general worker settled");
    await studio.harness.waitForIdle(BG);
    assert.equal(nestedUnit.status, "done");
    const nestedConvId = conversationId(nestedUnit.conversation)!;
    const nestedBinding = (await studio.harness.snapshot(BindingDoc, nestedConvId, BG))!;

    // 4. Single effective version per skill ID: v1 wins, v2 is absent, provenance is strictly ["handed"].
    const feeRefs = (nestedBinding.mounts ?? []).filter((ref) => ref.split("@")[0] === "skill-fee-ver");
    assert.deepEqual(feeRefs, [`skill-fee-ver@${v1}`], "nested worker must mount ONLY handed v1, never org v2");
    assert.deepEqual(nestedBinding.handed, { by: ROOT, refs: [`skill-fee-ver@${v1}`] });
    assert.deepEqual(nestedBinding.mountSources?.[`skill-fee-ver@${v1}`], ["handed"]);

    // 5. Catalog, skill_search, skill_read by ID, and explicit v2 refusal all agree on the exact single version.
    assert.ok(nestedCatalogs.length >= 1, "nested worker saw a skill catalog");
    const catalogMatches = nestedCatalogs[0]!.match(/\(skill-fee-ver\)/g) ?? [];
    assert.equal(catalogMatches.length, 1, `skill-fee-ver must appear exactly once in catalog:\n${nestedCatalogs[0]}`);
    assert.match(nestedCatalogs[0]!, /skill-fee-ver\) · handed to you for this work/);

    const searchHits = JSON.parse(nestedSearchText) as { id: string }[];
    assert.ok(searchHits.some((hit) => hit.id === "skill-fee-ver"), `skill_search must find skill-fee-ver: ${nestedSearchText}`);

    const readPage = JSON.parse(nestedReadByIdText) as { skill: string; text: string };
    assert.equal(readPage.skill, `skill-fee-ver@${v1}`, "skill_read by ID must resolve handed v1, not org v2");
    assert.match(readPage.text, /FEE_POLICY_V1/);
    assert.doesNotMatch(readPage.text, /FEE_POLICY_V2/);
    assert.match(nestedReadV2Error, /not a skill mounted on you/);

    // 6. RSI / work_facts attribution records listed & read strictly on handed v1 with zero attribution to v2.
    await studio.extensions.facts.flush();
    const v1Facts = await studio.engine.workFactsOf("skill-fee-ver", v1);
    const v2Facts = await studio.engine.workFactsOf("skill-fee-ver", v2);
    assert.ok(v1Facts.roots.read >= 1 && v1Facts.roots.listed >= 1, `v1 facts expected listed+read: ${JSON.stringify(v1Facts)}`);
    assert.equal(v2Facts.roots.read, 0, `v2 must have zero reads: ${JSON.stringify(v2Facts)}`);
    const matrix = await studio.engine.workFactsMatrix([String(nestedConvId)]);
    const feeRow = (matrix.assets as { asset: string; mount_sources?: Record<string, string[]> }[]).find((row) => row.asset === "skill-fee-ver");
    assert.ok(feeRow, "workFactsMatrix must contain nested worker's skill-fee-ver row");
    assert.deepEqual(feeRow.mount_sources, { configured: ["handed"], listed: ["handed"], read: ["handed"] });
  } finally {
    await studio.close();
  }
});
