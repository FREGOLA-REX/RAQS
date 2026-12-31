import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { BindingDoc, conversationId } from "../src/agent/documents.ts";
import { asInput, bindInputs, deliver, PlanDoc, revise, type Plan } from "../src/agent/plan.ts";
import { describeSteps } from "../src/agent/review.ts";
import { UnitInfoDoc, WorkDoc } from "../src/agent/work.ts";
import { workFileRef, workResultRef } from "../src/shared/work-result.ts";
import { TeamDoc } from "../src/team/team.ts";
import { call, openStudio, say, scriptedModels, startEngine } from "./support.ts";

const summary = { step: "source", item: "memo", required: true, acceptance: "States the trading-cost exception verbatim" };
const optional = { step: "source", item: "costs", required: false, acceptance: "Contains the verified fee tiers" };
const memo = "Standard fees are 12 bp; the first five liquidity sessions are excluded.";
const unrelated = "Unapproved attachment: alternate venue fee is 87 bp.";
const evidenceRefs = (line: string) => [...line.matchAll(/work:[1-9]\d*\/u[1-9]\d*@\d+#file=\d+/g)].map(match => match[0]);
const messageText = (message: Message) => typeof message.content === "string" ? message.content : message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");

test("a read-only Work can hand off a read and cited engine original, with an unread citation rejected separately", { timeout: 75_000 }, async () => {
  const fixture = await startEngine();
  const upload = (name: string, contents: string): string => {
    const path = join(fixture.root, name);
    writeFileSync(path, contents);
    return JSON.parse(execFileSync("curl", ["-fsS", "--unix-socket", fixture.engine.client.socketPath, "-F", "file=@" + path, "http://localhost/v1/resources"], { encoding: "utf8" })).report_id;
  };
  const sourceText = "Accepted exchange notice: 12 bp per side; exclude opening auctions.";
  const original = upload("notice.txt", sourceText);
  const unread = upload("other.txt", "Another notice: 16 bp.");
  let received = "", adopted = false;
  const models = scriptedModels(({ messages, last, text }) => {
    const first = messages.find(item => item.role === "user");
    const brief = first ? messageText(first) : "";
    const from = last.role === "toolResult" ? last.toolName : "";
    if (brief.startsWith("Work: Read the notice")) {
      if (last.role === "user") return call("artifact_read", { artifact_id: original, section: "/pages/0/text" });
      return say("Read " + original + " and verified 12 bp. The uninspected alternate ID is " + unread + ".");
    }
    if (brief.startsWith("Work: Open the adopted notice")) {
      if (last.role === "user") {
        const ref = text.match(/art-[0-9a-f]{24}/)?.[0];
        assert.ok(ref);
        return call("artifact_read", { artifact_id: ref, section: "/pages/0/text" });
      }
      if (from === "artifact_read" && last.role === "toolResult" && !last.isError) received = text;
      return say("Read the exact notice adopted for this step.");
    }
    if (last.role === "user" && text === "Verify the notices") return call("plan_set", { goal: "Verify notice provenance", steps: [
      { id: "source", title: "Read the notice", assignee: { kind: "general" }, dispatch: { objective: "Read the exact source notice." }, produces: [
        { id: "memo", description: "The exact exchange notice" }, { id: "other", description: "The exact alternate notice" },
      ] },
      { id: "reader", title: "Open the adopted notice", assignee: { kind: "general" }, dispatch: { objective: "Read the notice supplied in inputs." }, inputs: { deliveries: [summary] } },
    ] });
    if (last.role === "user" && text.includes('"Read the notice" done') && !adopted) {
      adopted = true;
      return call("plan_deliver", { plan: "p1", step: "source", status: "delivered", summary: "Check which source original can be accepted.", evidence: [], items: [
        { id: "memo", ref: original, summary: "Exact opening-auction exclusion.", accepted_for: ["reader"] },
        { id: "other", ref: unread, summary: "The Work named this ID.", accepted_for: [] },
      ] });
    }
    return say("Observed the per-item adoption decision.");
  });
  const studio = await openStudio(fixture, models, "read-engine-provenance");
  try {
    const { id } = await studio.conversations.create();
    const owner = conversationId(id)!;
    await studio.conversations.send(id, "Verify the notices");
    for (const deadline = Date.now() + 25_000; !received && Date.now() < deadline;) await delay(25);
    const plan = (await studio.harness.snapshot(PlanDoc, owner, BG))?.plans.p1;
    assert.match(received, /12 bp per side; exclude opening auctions/, JSON.stringify(plan));
    assert.deepEqual(plan?.steps[0]?.delivery?.items?.map(item => [item.id, item.ref]), [["memo", original]]);
    const issue = Object.values(plan?.issues ?? {}).find(issue => issue.item === "other");
    assert.match(issue?.summary ?? "", /read and returned by the current Work/);
    const work = (await studio.harness.snapshot(WorkDoc, owner, BG))!.units;
    const reader = Object.values(work).find(unit => unit.step === "reader")!;
    const info = await studio.harness.snapshot(UnitInfoDoc, conversationId(reader.conversation)!, BG);
    assert.deepEqual(info?.inputBinding?.items[0]?.adopted?.evidence, [original]);
  } finally { await studio.close(); await fixture.close(); }
});

test("Plan owns named edges, acceptance and immutable adoption", () => {
  const blank: Plan = { id: "p1", state: "active", goal: "", steps: [], revision: 0 };
  const source = { id: "source", title: "Source", produces: [{ id: "memo", description: "Protocol memo" }, { id: "costs", description: "Verified fee tiers" }] };
  const writer = { id: "writer", title: "Review", inputs: { deliveries: [summary, optional] } };
  const trader = { id: "trader", title: "Backtest", inputs: { deliveries: [{ ...summary, acceptance: "Has an instrument-level map" }, { ...optional, required: true }] } };
  assert.throws(() => revise(blank, "Unknown", [source, { ...writer, inputs: { deliveries: [{ ...summary, item: "unknown" }] } }]), /undeclared output/);
  assert.throws(() => revise(blank, "Cycle", [{ ...source, depends_on: ["writer"] }, writer]), /cycle/);
  const plan = { ...blank, ...revise(blank, "Review the actual contract", [source, writer, trader]).plan };
  assert.deepEqual(plan.steps[1]!.dependsOn, ["source"]);
  const review = describeSteps(plan.steps.map(asInput));
  assert.match(review, /produces memo: Protocol memo/);
  assert.match(review, /reads source\/memo \(required\): States the trading-cost exception verbatim/);
  assert.match(review, /reads source\/costs \(optional\): Contains the verified fee tiers/);
  const item = { id: "memo", ref: "work:12/u1@91#file=0", summary: "Read the protocol exception", accepted_for: ["writer"] };
  assert.throws(() => deliver(plan, "source", "delivered", "Complete", [], [item]), /missing declared outputs/);
  assert.throws(() => deliver(plan, "source", "partial", "Partial", [], [{ ...item, accepted_for: ["source"] }]), /does not request/);
  deliver(plan, "source", "partial", "No fee tiers", [], [item]);
  assert.deepEqual(bindInputs("2", plan, plan.steps[1]!, () => true)?.items.map(input => input.adopted?.evidence[0] ?? input.missing), [item.ref, "not adopted"]);
  assert.deepEqual(bindInputs("2", plan, plan.steps[2]!, () => true)?.items.map(input => input.missing), ["acceptance not met", "not adopted"]);
  assert.equal(bindInputs("2", plan, plan.steps[1]!, () => false)?.items[0]?.missing, "unreadable");
  assert.throws(() => deliver(plan, "source", "partial", "Swapped original", [], [{ ...item, ref: "work:12/u1@92#file=0" }]), /already adopted/);
  const newWriter = { ...writer, inputs: { deliveries: [{ ...summary, acceptance: "Verifies a different exception" }, optional] } };
  const amended = { ...plan, ...revise(plan, plan.goal, [source, newWriter, trader]).plan };
  assert.equal(bindInputs("2", amended, amended.steps[1]!, () => true)?.items[0]?.missing, "acceptance not met");
});

test("a Plan routes a partial file delivery to the Team members that need it and keeps Board grants separate", { timeout: 65_000 }, async () => {
  const fixture = await startEngine();
  let sourceRef = "", laterRef = "", selected = "", final = "", blocked = "", requiredStudyBlocked = "";
  const laterMemo = "Draft correction: the exception would move to seven sessions, subject to approval.";
  const briefs: Record<string, string> = {};
  const reads: Record<string, string> = {};
  const rejections: Record<string, string> = {};
  const versionRejections: Record<string, string> = {};
  const blind: Record<string, boolean> = {};
  const peerReviews: Record<string, string> = {};
  const stages = [
    { title: "Exception reviewer", brief: "Read the fee memo and state the exact exclusion for the user's comparison.", inputs: ["source/memo", "source/costs"] },
    { title: "Scope reviewer", brief: "Read the fee memo and check the limit of inference without the fee tiers.", inputs: ["source/memo"] },
    { title: "Independent critic", brief: "Give a blind critique of the question using only the stated public brief.", inputs: [] },
  ];
  const models = scriptedModels(({ messages, last, text }) => {
    const system = messages.filter(message => message.role === "system").map(message => [messageText(message), ...Object.values(message.sections ?? {})].join("\n")).join("\n");
    const first = messages.find(message => message.role === "user");
    const initial = first ? messageText(first) : "";
    const from = last.role === "toolResult" ? last.toolName : "";
    if (system.includes("You are the independent judge of a research team")) {
      const winner = text.split(/(?==== e\d+ by u\d+ \(result\) ===)/).find(block => block.includes(memo) && block.includes("Fee tiers stay unverified."))?.match(/=== (e\d+) by/)?.[1] ?? null;
      return call("record_ranking", { ranking: winner ? [{ entry: winner, rank: 1, supported: "Exact memo wording and the missing tiers", problems: "No fee-tier calculation" }] : [], winner, reasons: "Only the selected candidate quotes the exception and retains the missing tiers." });
    }
    if (system.includes("You lead a research team")) {
      if (last.role === "user" && text.startsWith("Work:")) return call("team_stage", { members: stages });
      if (last.role === "user") return call("team_stage", {});
      if (from === "team_stage") return text.includes("call team_select") ? call("team_select", {}) : say("Waiting for the stage report.");
      if (from === "team_select") { selected = text; return call("team_finish", { summary: "The memo supports the exception and the fee tiers are still unverified." }); }
      if (from === "team_finish") return say("The selected reading quotes the memo and keeps fee-tier inference open.");
      return say("Waiting for the stage report.");
    }
    if (initial.startsWith("Work: Publish fee memo")) {
      const later = messages.some(message => message.role === "user" && messageText(message).includes("Publish a later draft"));
      const path = (file: string) => {
        const raw = messages.filter(message => message.role === "toolResult" && message.toolName === "write").map(messageText).findLast(text => text.includes(file));
        return /"workspace_path":"([^"]+)"/.exec(raw ?? "")?.[1] ?? "";
      };
      if (last.role === "user") return call("write", { path: "memo.md", content: later ? laterMemo : memo });
      if (later && from === "write") return call("read", { path: path("memo.md") });
      if (later && from === "read") return call("work_return", { main: path("memo.md") });
      if (later) return say("Published a proposed correction as a later original.");
      if (from === "write") return path("private.md") ? call("read", { path: path("memo.md") }) : call("write", { path: "private.md", content: unrelated });
      if (from === "read") return text.includes(unrelated) ? call("work_return", { main: path("memo.md"), attachments: [path("private.md")] }) : call("read", { path: path("private.md") });
      return say("Published the memo and an unrelated attachment. The fee tiers are missing.");
    }
    const stage = stages.find(stage => initial.startsWith(`Work: ${stage.title}`));
    if (stage) {
      const name = stage.title;
      if (last.role === "user" && text.includes("Team review stage")) {
        const entry = text.match(/e\d+/)?.[0];
        return call("board_read", { entry: entry! });
      }
      if (last.role === "user") { briefs[name] = text; return call("board_read", {}); }
      if (from === "board_read") {
        const page = JSON.parse(text);
        if (page.entries) {
          blind[name] = page.total === 0;
          return call("work_result", { unit: sourceRef, offset: 0, limit: 8000 });
        }
        peerReviews[name] = page.text;
        return say("Peer checked. The proposal makes no measured return claim.");
      }
      if (from === "work_result") {
        if (last.role === "toolResult" && !last.isError) {
          reads[name] = JSON.parse(text).text;
          return call("work_result", { unit: sourceRef.replace("#file=0", "#file=1") });
        }
        if (!rejections[name]) {
          rejections[name] = text;
          return call("work_result", { unit: laterRef });
        }
        versionRejections[name] = text;
        if (name === "Exception reviewer") return say(`${reads[name]} Fee tiers stay unverified.`);
        if (name === "Scope reviewer") return say(`${reads[name]} Do not infer a net return.`);
        return say("Independent critique: no original was assigned to me and no comparison is established.");
      }
      return say("Ready for the assigned task.");
    }
    if (last.role === "user" && text.startsWith("Review liquidity")) {
      return call("plan_set", { goal: text, steps: [
        { id: "source", title: "Publish fee memo", assignee: { kind: "general" }, produces: [{ id: "memo", description: "Exact fee memo" }, { id: "costs", description: "Verified fee tiers" }] },
        { id: "review", title: "Compare independent readings", assignee: { kind: "team", topology: "diverge" }, inputs: { deliveries: [summary, optional] } },
        { id: "backtest", title: "Backtest with cost tiers", assignee: { kind: "general" }, inputs: { deliveries: [{ ...optional, required: true }] } },
        { id: "study", title: "Require native memo inside the Study", assignee: { kind: "study" }, inputs: { deliveries: [summary] } },
      ] });
    }
    if (from === "plan_set") return call("work_start", { plan: "p1", step: "source", title: "Publish fee memo", objective: "Write the exact fee memo and its unrelated attachment.", returns: "files" });
    if (last.role === "user" && text.includes("[Work unit u1")) {
      if (sourceRef) {
        laterRef = evidenceRefs(text)[0] ?? "";
        return call("team_start", { plan: "p1", step: "review", title: "Independent review", kind: "work", topology: "diverge", question: "What liquidity exception does the original memo support, and what remains unverified?" });
      }
      sourceRef = evidenceRefs(text)[0] ?? "";
      return call("work_result", { unit: sourceRef });
    }
    if (from === "work_result" && !final && JSON.parse(text).evidence_ref === sourceRef) {
      return call("plan_deliver", { plan: "p1", step: "source", status: "partial", summary: "The memo is usable; verified fee tiers are missing.", evidence: [], items: [{ id: "memo", ref: sourceRef, summary: "Read the liquidity exception in the exact memo.", accepted_for: ["review", "study"] }] });
    }
    if (from === "plan_deliver" && !blocked) return call("work_start", { plan: "p1", step: "backtest", title: "Backtest", objective: "Use the required fee tiers." });
    if (from === "work_start" && last.role === "toolResult" && last.isError) {
      blocked = text;
      return call("work_send", { unit: "u1", message: "Publish a later draft with proposed alternative wording without adopting it in the Plan." });
    }
    if (last.role === "user" && text.includes("[Work unit u2")) {
      final = text;
      const ref = /work:\d+\/u2@\d+/.exec(text)?.[0];
      return call("plan_deliver", { plan: "p1", step: "review", status: "delivered", summary: "The selected reading quotes the liquidity exception and retains the missing fee tiers.", evidence: [ref!] });
    }
    if (from === "plan_deliver" && final) return say(`${reads["Exception reviewer"]} Fee tiers stay unverified.`);
    return say("Waiting for the announced result.");
  });
  const studio = await openStudio(fixture, models, "named-team-inputs");
  try {
    const entry = await studio.conversations.create("Read the exact fee memo", { autoTitle: false });
    await studio.conversations.send(entry.id, "Review liquidity costs and clarify the exception and what is missing.");
    const parent = await studio.conversations.conversation(entry.id);
    const until = Date.now() + 45000;
    for (;;) {
      await studio.harness.waitForIdle(BG);
      const plan = (await studio.harness.snapshot(PlanDoc, parent.id, BG))?.plans.p1;
      if (plan?.steps.find(step => step.id === "review")?.status === "delivered") break;
      if (Date.now() > until) assert.fail(JSON.stringify({ plan, final, blocked, briefs, reads, rejections, selected, messages: (await parent.context(BG)).messages.slice(-12) }));
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const works = (await studio.harness.snapshot(WorkDoc, parent.id, BG))!.units;
    assert.deepEqual(Object.keys(works), ["u1", "u2"]);
    assert.match(blocked, /source\/costs \(not adopted\)/);
    assert.equal(sourceRef, workFileRef(workResultRef(entry.id, "u1", works.u1!.publications![0]!), 0));
    assert.equal(laterRef, workFileRef(workResultRef(entry.id, "u1", works.u1!.resultRef!.entry), 0));
    assert.notEqual(laterRef, sourceRef);
    assert.deepEqual(reads, { "Exception reviewer": memo, "Scope reviewer": memo });
    assert.equal(Object.keys(rejections).length, 3);
    for (const error of Object.values(rejections)) assert.match(error, /not declared as an input/);
    assert.equal(Object.keys(versionRejections).length, 3);
    for (const error of Object.values(versionRejections)) assert.match(error, /not declared as an input/);
    assert.deepEqual(blind, { "Exception reviewer": true, "Scope reviewer": true, "Independent critic": true });
    assert.equal(Object.keys(peerReviews).length, 3);
    assert.match(briefs["Exception reviewer"]!, /source\/costs .*missing — not adopted/);
    assert.doesNotMatch(briefs["Scope reviewer"]!, /source\/costs/);
    assert.ok(!briefs["Independent critic"]!.includes(sourceRef));
    const lead = conversationId(works.u2!.conversation)!;
    const team = (await studio.harness.snapshot(TeamDoc, lead, BG))!;
    const members = (await studio.harness.snapshot(WorkDoc, lead, BG))!.units;
    const bindings = await Promise.all(team.stages[0]!.members.map(async name => (await studio.harness.snapshot(UnitInfoDoc, conversationId(members[name]!.conversation)!, BG))?.inputBinding));
    assert.deepEqual(bindings.map(binding => binding?.items.map(item => item.adopted?.evidence[0] ?? item.missing)), [[sourceRef, "not adopted"], [sourceRef], []]);
    assert.match(team.board.find(item => item.id === team.selection?.entry)!.text, /first five liquidity sessions are excluded/);
    assert.match(final, /fee tiers are still unverified|keeps fee-tier inference open/i);
    const data = await studio.engine.call("data.prepare_example", { professional: true }, { kind: "workspace" }, "plan-input-data", {}) as { id: string };
    const draft = await studio.engine.call("study.draft", { objective: "Inspect the fixed source restriction.", dataset: data.id, auto_fields: [] }, { kind: "workspace" }, "plan-input-draft", {}) as { request: import("../src/engine/client.ts").JsonObject };
    try {
      await studio.extensions.work.start(studio.harness, parent, "strict-study", { title: "Frozen reader", objective: "Only read frozen materials", mode: "research", plan: "p1", step: "study", study_request: draft.request }, BG);
    } catch (error) { requiredStudyBlocked = String(error); }
    assert.match(requiredStudyBlocked, /source\/memo \(unreadable\)/);
    assert.deepEqual(Object.keys((await studio.harness.snapshot(WorkDoc, parent.id, BG))!.units), ["u1", "u2"]);
    const bound = await studio.harness.snapshot(BindingDoc, lead, BG);
    assert.equal(bound?.kind, "workspace");
    if (process.env.RAQS_TEST_INPUT_EVIDENCE) {
      const plan = (await studio.harness.snapshot(PlanDoc, parent.id, BG))?.plans.p1;
      const tracks = await Promise.all([parent.id, lead, ...Object.values(members).map(member => conversationId(member.conversation)!)].map(async id => {
        const conversation = (await studio.harness.conversation(id, BG))!;
        const messages = (await conversation.context(BG)).messages.filter(message => message.role !== "system");
        return { id: String(id), messages };
      }));
      writeFileSync(process.env.RAQS_TEST_INPUT_EVIDENCE, JSON.stringify({ sourceRef, laterRef, memo, plan, bindings, team, tracks, briefChecks: { blind, reads, rejections, versionRejections, blocked, requiredStudyBlocked, final } }, null, 2));
    }
  } finally {
    await studio.close();
    await fixture.close();
  }
});

test("a Study reads only the exact Plan original admitted by its frozen draft", { timeout: 55_000 }, async () => {
  const fixture = await startEngine();
  const { execFileSync } = await import("node:child_process");
  const { join } = await import("node:path");
  const upload = (file: string, content: string): string => {
    const path = join(fixture.root, file);
    writeFileSync(path, content);
    return JSON.parse(execFileSync("curl", ["--silent", "--show-error", "--fail", "--unix-socket", fixture.engine.client.socketPath, "-F", `file=@${path}`, "http://localhost/v1/resources"], { encoding: "utf8" })).report_id;
  };
  const admittedText = "The archived report specifies a 12 bp fee schedule with no opening auction.";
  const excludedText = "The alternate report specifies a confidential 83 bp rate.";
  let admitted = "", excluded = "", draftId = "", studyBrief = "", read = "", refused = "";
  const models = scriptedModels(({ messages, last, text }) => {
    const first = messages.find(message => message.role === "user");
    if (first && messageText(first).startsWith("Work: Frozen fee audit")) {
      if (last.role === "user") { studyBrief = text; return call("artifact_read", { artifact_id: admitted, section: "/pages/0/text" }); }
      if (last.role === "toolResult" && last.toolName === "artifact_read") {
        if (!last.isError && !read) { read = text; return call("artifact_read", { artifact_id: excluded, section: "/pages/0/text" }); }
        refused = text;
        return call("study_finish", { summary: "Read the admitted fee report; alternate rate not established.", evidence: [admitted], report: { verdict: "Admitted fee schedule confirmed.", findings: [admittedText], limitations: ["The alternate report was not admitted."], next_steps: [] } });
      }
      return say("The 12 bp fee schedule excludes the opening auction. The alternate rate is unverified.");
    }
    if (last.role === "user" && text.startsWith("Compare the authority")) {
      return call("plan_set", { goal: "Read only the admitted fee report", steps: [
        { id: "reports", title: "Select the archived reports", assignee: { kind: "self" }, produces: [{ id: "admitted", description: "Original fee report" }, { id: "alternate", description: "Alternate fee report" }] },
        { id: "check", title: "Audit the frozen fee assumptions", assignee: { kind: "study" }, inputs: { deliveries: [
          { step: "reports", item: "admitted", required: true, acceptance: "States the archived fee schedule" },
          { step: "reports", item: "alternate", required: false, acceptance: "States the alternate fee schedule" },
        ] } },
      ] });
    }
    if (last.role === "toolResult" && last.toolName === "plan_set") return call("plan_deliver", { plan: "p1", step: "reports", status: "delivered", summary: "Both reports are in the Library.", evidence: [], items: [
      { id: "admitted", ref: admitted, summary: "The archived fee report.", accepted_for: ["check"] },
      { id: "alternate", ref: excluded, summary: excludedText, accepted_for: ["check"] },
    ] });
    if (last.role === "toolResult" && last.toolName === "plan_deliver") return call("work_start", { plan: "p1", step: "check", title: "Frozen fee audit", objective: "Read the admitted original and state the assumption and its limit.", research: true, study_draft: draftId });
    return say("The fee audit will report the frozen source it used.");
  });
  const studio = await openStudio(fixture, models, "frozen-plan-inputs");
  try {
    admitted = upload("fee-memo.txt", admittedText);
    excluded = upload("alternate-memo.txt", excludedText);
    assert.match(admitted, /^art-/);
    assert.match(excluded, /^art-/);
    const data = await studio.engine.call("data.prepare_example", { professional: true }, { kind: "workspace" }, "frozen-input-data", {}) as { id: string };
    const draft = await studio.engine.call("study.draft", { objective: "Audit only the admitted archived fee report.", dataset: data.id, auto_fields: [], report_ids: [admitted] }, { kind: "workspace" }, "frozen-input-draft", {}) as { draft_id: string };
    draftId = draft.draft_id;
    const entry = await studio.conversations.create("Frozen fee audit", { autoTitle: false });
    await studio.conversations.send(entry.id, `Compare the authority of archived report ${admitted} and alternate report ${excluded} under the prepared frozen audit.`);
    const parent = await studio.conversations.conversation(entry.id);
    const until = Date.now() + 40_000;
    for (;;) {
      await studio.harness.waitForIdle(BG);
      const work = (await studio.harness.snapshot(WorkDoc, parent.id, BG))?.units.u1;
      if (work?.studyId && !["running", "paused", "waiting_input"].includes(work.status)) {
        const child = conversationId(work.conversation)!;
        const info = (await studio.harness.snapshot(UnitInfoDoc, child, BG))!;
        assert.deepEqual(info.inputBinding?.items.map(item => item.adopted?.evidence[0] ?? item.missing), [admitted, "unreadable"]);
        assert.equal((await studio.harness.snapshot(BindingDoc, child, BG))?.studyId, work.studyId);
        assert.match(studyBrief, /reports\/alternate .*missing — unreadable/);
        assert.ok(!studyBrief.includes(excluded) && !studyBrief.includes(excludedText));
        assert.ok(read.includes(admittedText), read);
        assert.match(refused, /Report not granted to this task/);
        const study = await studio.engine.study(work.studyId);
        assert.equal(study.state, "completed");
        assert.match(JSON.stringify(study.answer), /12 bp fee schedule with no opening auction/);
        if (process.env.RAQS_TEST_INPUT_EVIDENCE) {
          writeFileSync(process.env.RAQS_TEST_INPUT_EVIDENCE.replace(/\.json$/, "-study.json"), JSON.stringify({ admitted, excluded, studyBrief, read, refused, binding: info.inputBinding, study }, null, 2));
        }
        break;
      }
      if (Date.now() > until) assert.fail(JSON.stringify({ work, studyBrief, read, refused, messages: (await parent.context(BG)).messages.slice(-12) }));
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  } finally {
    await studio.close();
    await fixture.close();
  }
});
