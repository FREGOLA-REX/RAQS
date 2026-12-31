import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { BindingDoc, conversationId } from "../src/agent/documents.ts";
import { PlanDoc, plain } from "../src/agent/plan.ts";
import { readWorkResultPublication, UnitInfoDoc, WorkDoc, type UnitRecord } from "../src/agent/work.ts";
import { EngineClient } from "../src/engine/client.ts";
import { startGateway } from "../src/http/server.ts";
import { Studio } from "../src/studio.ts";
import { call, say, scriptedModels, startEngine, openStudio, PROFILE, PROJECT, PYTHON, QUIET_SWITCHES } from "./support.ts";

type Config = { root: string; socket: string; report: string; draft: string; boundary: "adopted" | "started" | "returning" };
type CrashWork = { units: Record<string, UnitRecord> };
const SOURCE = "The archived fee schedule applies 12 bp to both sides and excludes the opening auction.";
const ORIGINAL = "Audit the original archived fee schedule before reporting the market convention.";

async function until<T>(read: () => Promise<T | undefined>, description: string): Promise<T> {
  for (const deadline = Date.now() + 20_000; Date.now() < deadline;) {
    const found = await read();
    if (found !== undefined) return found;
    await delay(20);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function open(config: Config, resume = true, onStudy?: () => void) {
  const models = scriptedModels(({ messages, last, text }) => {
    const first = messages.find(message => message.role === "user");
    if (first && JSON.stringify(first.content).includes(`Work: Frozen fee audit`)) {
      if (last.role === "user") {
        assert.match(text, /reports\/fee \(required/);
        assert.match(text, new RegExp(config.report));
        onStudy?.();
        return call("artifact_read", { artifact_id: config.report, section: "/pages/0/text" });
      }
      if (last.role === "toolResult" && last.toolName === "artifact_read") {
        assert.ok(!last.isError && text.includes(SOURCE), text);
        return call("study_finish", { summary: SOURCE, evidence: [config.report], report: {
          verdict: "Archived fee convention confirmed.", findings: [SOURCE], limitations: ["No trading performance estimated."], next_steps: [],
        } });
      }
      return say(SOURCE);
    }
    if (last.role === "user" && text.startsWith("Adopt archive")) {
      return call("plan_set", { goal: "Audit the archived fee schedule", steps: [
        { id: "reports", title: "Choose the fee schedule", assignee: { kind: "self" }, produces: [{ id: "fee", description: "The approved archival copy" }] },
        { id: "check", title: "Frozen fee audit", assignee: { kind: "study" },
          dispatch: { objective: ORIGINAL, study_draft: config.draft },
          inputs: { deliveries: [{ step: "reports", item: "fee", required: true, acceptance: "Shows fees and the auction exclusion" }] },
        },
      ] });
    }
    if (last.role === "toolResult" && last.toolName === "plan_set") {
      return call("plan_deliver", { plan: "p1", step: "reports", status: "delivered", summary: "Adopted the archive schedule.", evidence: [],
        items: [{ id: "fee", ref: config.report, summary: "This is the archived source.", accepted_for: ["check"] }],
      });
    }
    return say("The available archive is recorded.");
  });
  return Studio.open({
    projectDir: PROJECT, root: join(config.root, "studio"), python: PYTHON, profile: PROFILE,
    credentials: join(config.root, "credentials.json"), models,
    model: { provider: "faux", modelId: "faux-1", thinking: "off" }, engine: new EngineClient(config.socket),
    resume, switches: { ...QUIET_SWITCHES, tool_loading: "full" },
  });
}

async function killAtBoundary(path: string) {
  const config = JSON.parse(readFileSync(path, "utf8")) as Config;
  assert.equal(resolve(path), join(resolve(config.root), "plan-dispatch.json"));
  let parent: string;
  let work: CrashWork | undefined;
  const crash = (details: object) => {
    writeFileSync(join(config.root, "boundary.json"), JSON.stringify({ parent, ...details }, null, 2));
    process.kill(process.pid, "SIGKILL");
  };
  const studio = await open(config, true, () => {
    if (config.boundary === "started") crash({ boundary: "started", work });
  });
  parent = (await studio.conversations.create("Plan admission recovery", { autoTitle: false })).id;
  studio.harness.subscribeCommits(({ seq, changes }) => {
    const update = changes.find(change => change.type === "document" && change.record.kind === "raqs.work" && String(change.conversationId) === parent);
    if (update?.type === "document") work = (update.value ?? undefined) as CrashWork | undefined;
    if (config.boundary === "adopted") {
      const wake = changes.find(change => change.type === "task" && change.value.kind === "raqs.plan-dispatch");
      const plan = changes.find(change => change.type === "document" && change.record.kind === "raqs.plan" && String(change.conversationId) === parent);
      if (wake && plan?.type === "document") crash({ boundary: "adopted", seq, wake, plan: plan.value, work });
    }
    if (config.boundary === "returning") {
      const late = changes.find(change => {
        if (change.type !== "task" || change.value.kind !== "raqs.work-supervisor" || change.value.state.status !== "running") return false;
        const checkpoint = change.value.state.checkpoint;
        return checkpoint !== null && typeof checkpoint === "object" && !Array.isArray(checkpoint) && checkpoint.phase === "decide";
      });
      if (late) crash({ boundary: "returning", seq, late, work });
    }
  });
  await studio.conversations.send(parent, `Adopt archive ${config.report} for the frozen audit.`, { requestId: "dispatch-original" });
}

if (process.argv[2] && resolve(process.argv[1]!) === resolve(import.meta.filename)) {
  await killAtBoundary(process.argv[2]);
} else for (const scenario of ["adopted", "started", "approval withdrawn", "cancel during Study", "cancel before Study handback"] as const) {
  const boundary = scenario === "adopted" ? "adopted" : scenario === "cancel before Study handback" ? "returning" : "started";
  test(`Plan Study recovery after ${scenario}`, { timeout: 75_000 }, async () => {
    const fixture = await startEngine();
    let studio: Studio | undefined;
    let gateway: Awaited<ReturnType<typeof startGateway>> | undefined;
    let child: ReturnType<typeof spawn> | undefined;
    let output = "";
    try {
      const root = fixture.root;
      const file = join(root, "fee-schedule.txt");
      writeFileSync(file, SOURCE);
      const socket = fixture.engine.client.socketPath;
      const report = (JSON.parse(execFileSync("curl", ["--silent", "--show-error", "--fail", "--unix-socket", socket, "-F", `file=@${file}`, "http://localhost/v1/resources"], { encoding: "utf8" })) as { report_id: string }).report_id;
      const engine = fixture.engine.client;
      const data = await engine.call("data.prepare_example", { professional: true }, { kind: "workspace" }, "dispatch/data", {}) as { id: string };
      const { draft_id: draft } = await engine.call("study.draft", { objective: ORIGINAL, dataset: data.id, auto_fields: [], report_ids: [report], budget: { experiments: 0 } }, { kind: "workspace" }, "dispatch/draft", {}) as { draft_id: string };
      const config: Config = { root, socket, report, draft, boundary };
      const path = join(root, "plan-dispatch.json");
      writeFileSync(path, JSON.stringify(config));
      child = spawn(process.execPath, [import.meta.filename, path], { stdio: ["ignore", "pipe", "pipe"] });
      child.stdout?.on("data", bytes => { output += String(bytes); });
      child.stderr?.on("data", bytes => { output += String(bytes); });
      const exit = await new Promise<NodeJS.Signals | null>((done, fail) => { child!.once("error", fail); child!.once("exit", (_code, signal) => done(signal)); });
      assert.equal(exit, "SIGKILL", output);
      const proof = JSON.parse(readFileSync(join(root, "boundary.json"), "utf8")) as { parent: string; work?: CrashWork; plan?: { plans: Record<string, { steps: { delivery?: { items?: { ref: string }[] } }[] }> }; wake?: unknown };
      if (boundary === "adopted") {
        assert.equal(proof.plan?.plans.p1?.steps[0]?.delivery?.items?.[0]?.ref, report);
        assert.ok(proof.wake);
        assert.equal(Object.keys(proof.work?.units ?? {}).length, 0);
      } else {
        assert.equal(proof.work?.units.u1?.status, "running");
        assert.equal(proof.work?.units.u1?.resultRef, undefined);
        assert.equal((await engine.study(proof.work!.units.u1!.studyId!)).state, boundary === "started" ? "running" : "completed");
      }
      let recoveredCalls = 0;
      studio = await open(config, false, () => { recoveredCalls += 1; });
      const owner = conversationId(proof.parent)!;
      const readWork = () => studio!.harness.snapshot(WorkDoc, owner, BG);
      if (scenario === "cancel during Study" || scenario === "cancel before Study handback") {
        gateway = await startGateway(studio, { port: 0 });
        const response = await fetch(`http://127.0.0.1:${gateway.port}/api/conversations/${owner}/plans/p1`, {
          method: "POST", headers: { "x-raqs-token": gateway.token, "Content-Type": "application/json" },
          body: JSON.stringify({ action: "cancel", step: "check" }),
        });
        assert.equal(response.status, 200, await response.text());
        const studyId = proof.work!.units.u1!.studyId!;
        assert.ok((await studio.harness.inspect(BG)).tasks.some(task => task.record.kind === "raqs.stop-invalidated-work"));
        await gateway.close();
        gateway = undefined;
        await studio.close();
        studio = await open(config, true, () => { recoveredCalls += 1; });
        await until(async () => {
          const state = (await engine.study(studyId)).state;
          return state === (boundary === "returning" ? "completed" : "cancelled") ? state : undefined;
        }, "the durable Study stop");
        const plan = (await studio.harness.snapshot(PlanDoc, owner, BG))!.plans.p1!;
        const worker = (await readWork())!.units.u1!;
        assert.equal(plan.steps.find(step => step.id === "reports")?.status, "delivered");
        assert.equal(plan.steps.find(step => step.id === "check")?.status, "blocked");
        assert.equal(worker.status, "discarded");
        assert.equal(worker.resultRef, undefined);
        assert.equal(recoveredCalls, 0);
        if (boundary === "returning") {
          const parent = await studio.conversations.conversation(proof.parent);
          const entries = await until(async () => {
            const entries = (await parent.context(BG)).entries;
            return entries.some(entry => entry.kind === "raqs.work-result" && (entry.data as { superseded?: boolean }).superseded === true && JSON.stringify(entry.data).includes(SOURCE)) ? entries : undefined;
          }, "the superseded original handback");
          assert.ok(!entries.some(entry => entry.kind === "raqs.work-report"));
        }
        return;
      }
      if (scenario === "approval withdrawn") {
        await studio.conversations.update(proof.parent, { decisions: "plan" });
        studio.harness.resume();
        const held = await until(async () => {
          const unit = (await readWork())?.units.u1;
          return unit?.status === "blocked" ? unit : undefined;
        }, "the recovered assignment to wait for current approval");
        assert.equal(recoveredCalls, 0);
        assert.equal(held.conversation, proof.work?.units.u1?.conversation);
        assert.equal(held.attempt, proof.work?.units.u1?.attempt);
        assert.equal(held.studyId, proof.work?.units.u1?.studyId);
        assert.match(held.summary ?? "", /needs the user's approval/);
        assert.equal((await readWork())?.started?.reduce((total, entry) => total + entry.units, 0), 1);
        if (process.env.RAQS_PLAN_DISPATCH_EVIDENCE) writeFileSync(join(process.env.RAQS_PLAN_DISPATCH_EVIDENCE, "plan-dispatch-hold.json"),
          JSON.stringify({ proof, held, recoveredCalls, work: await readWork(), processLog: output }, null, 2));
        return;
      }
      if (boundary === "adopted") {
        await studio.harness.commit(async tx => {
          const plan = plain((await tx.doc(PlanDoc, owner)).plans.p1!);
          await studio!.extensions.work.wakePlan(tx, owner, plan);
          await studio!.extensions.work.wakePlan(tx, owner, plan);
        }, BG);
      }
      studio.harness.resume();
      const running = await until(async () => (await readWork())?.units.u1, "the original durable dispatch");
      gateway = await startGateway(studio, { port: 0 });
      const url = `http://127.0.0.1:${gateway.port}/api/conversations/${owner}/work`;
      const retry = async (requestId: string) => {
        const response = await fetch(url, { method: "POST", headers: { "x-raqs-token": gateway!.token, "Content-Type": "application/json" },
          body: JSON.stringify({ requestId, plan: "p1", step: "check", title: "Retry", objective: "Retry the exact planned Study.", research: true }) });
        const result = await response.json();
        assert.equal(response.status, 200, JSON.stringify(result));
        return result;
      };
      const requests = await Promise.all([retry("http-a"), retry("http-a"), retry("http-b")]);
      assert.deepEqual(requests, Array(3).fill({ name: "u1", conversation: running.conversation, studyId: running.studyId }));
      const settled = await until(async () => {
        const unit = (await readWork())?.units.u1;
        return unit?.status === "done" ? unit : undefined;
      }, "settlement of the recovered Study");
      assert.equal(settled.attempt, running.attempt);
      assert.equal(settled.conversation, running.conversation);
      assert.equal(settled.studyId, running.studyId);
      if (boundary === "started") {
        assert.equal(settled.attempt, proof.work?.units.u1?.attempt);
        assert.equal(settled.conversation, proof.work?.units.u1?.conversation);
        assert.equal(settled.studyId, proof.work?.units.u1?.studyId);
      }
      const work = await readWork();
      assert.equal(Object.keys(work!.units).length, 1);
      assert.equal(work!.started?.reduce((total, entry) => total + entry.units, 0), 1);
      assert.equal(settled.publications?.length, 1);
      const unit = conversationId(settled.conversation)!;
      const study = await engine.study(settled.studyId!);
      const binding = await studio.harness.snapshot(BindingDoc, unit, BG);
      const info = await studio.harness.snapshot(UnitInfoDoc, unit, BG);
      assert.equal(info?.inputBinding?.items[0]?.adopted?.evidence[0], report);
      assert.equal(binding?.studyId, study.study_id);
      assert.equal(study.state, "completed");
      assert.match(JSON.stringify(study.answer), /12 bp to both sides and excludes the opening auction/);
      const db = new DatabaseSync(join(root, "research.sqlite"), { readOnly: true });
      try {
        assert.equal(db.prepare("SELECT count(*) AS n FROM tasks").get()?.n, 1);
        assert.deepEqual(db.prepare("SELECT kind, count(*) AS n FROM events WHERE kind IN ('admitted', 'work_started') GROUP BY kind ORDER BY kind").all().map(row => [row.kind, row.n]), [["admitted", 1], ["work_started", 1]]);
      } finally { db.close(); }
      const trail = await (await studio.harness.conversation(unit, BG))!.context(BG);
      assert.ok(trail.messages.some(message => message.role === "toolResult" && message.toolName === "artifact_read" && JSON.stringify(message.content).includes(SOURCE)));
      if (process.env.RAQS_PLAN_DISPATCH_EVIDENCE) writeFileSync(join(process.env.RAQS_PLAN_DISPATCH_EVIDENCE, `plan-dispatch-${boundary}.json`),
        JSON.stringify({ boundary, proof, requests, work, binding, info, study, trail, processLog: output }, null, 2));
    } finally {
      if (child?.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await gateway?.close();
      await studio?.close();
      await fixture.close();
    }
  });
}

if (!process.argv[2]) test("an approved older Plan cannot authorize explicit or durable dispatch of a changed revision", { timeout: 45_000 }, async () => {
  const fixture = await startEngine();
  const model = scriptedModels(({ last, text }) => {
    if (last.role === "user" && text === "Prepare approval") {
      return call("plan_set", { goal: "Approval boundary", steps: [{ id: "read", title: "Read the old scope", assignee: { kind: "general" } }] });
    }
    if (last.role === "user" && text === "Prepare a larger scope") {
      return call("plan_set", { plan: "p1", why: "The user requested an expanded scope.", goal: "Expanded scope", steps: [{ id: "read", title: "Read the expanded scope", assignee: { kind: "general" }, dispatch: { objective: "Only this revision grants the expanded scope." } }] });
    }
    if (last.role === "toolResult" && last.toolName === "plan_set") return call("ask_user", { plan: "p1", question: "Run this exact version of the Plan?" });
    return say("Plan received.");
  });
  const studio = await openStudio(fixture, model, "approval-scope");
  try {
    const entry = await studio.conversations.create();
    const owner = conversationId(entry.id)!;
    const parent = await studio.conversations.conversation(entry.id);
    await studio.conversations.update(entry.id, { decisions: "plan" });
    await studio.conversations.send(entry.id, "Prepare approval");
    const question = () => studio.harness.snapshot(UnitInfoDoc, owner, BG).then(info => info?.question && !info.question.answered ? info.question : undefined);
    const old = await until(question, "the first approval");
    await studio.conversations.send(entry.id, "Run on Auto", { question: old.id });
    await studio.harness.waitForIdle(BG);
    await studio.conversations.send(entry.id, "Prepare a larger scope");
    const current = await until(question, "the new approval");
    assert.equal(current.planRevision, 2);
    await assert.rejects(studio.extensions.work.start(studio.harness, parent, "old-grant", { plan: "p1", step: "read", title: "Retry", objective: "Retry" }, BG), /revision 2 needs the user's approval/);
    assert.equal(Object.keys((await studio.harness.snapshot(WorkDoc, owner, BG))?.units ?? {}).length, 0);
    await studio.conversations.send(entry.id, "Run on Auto", { question: current.id });
    const unit = await until(async () => (await studio.harness.snapshot(WorkDoc, owner, BG))?.units.u1, "execution after current approval");
    assert.equal(unit.stepRevision, 2);
  } finally { await studio.close(); await fixture.close(); }
});

if (!process.argv[2]) test("an answer resumes the same Plan Work and its earlier publication stays readable", { timeout: 45_000 }, async () => {
  const fixture = await startEngine();
  const model = scriptedModels(({ last, text }) => {
    if (last.role === "user" && text === "Confirm the unavailable fee") {
      return call("plan_set", { goal: "Report the desk's fee", steps: [
        { id: "fee", title: "Check desk fee", assignee: { kind: "general" }, dispatch: { objective: "Ask the user for the desk's private fee before reporting it." } },
      ] });
    }
    if (last.role === "user" && text.includes("Work: Check desk fee")) return call("ask_user", { question: "What exact private fee does the desk charge?", needs_user: true });
    if (last.role === "user" && text.includes("12 bp on each side")) return say("The desk confirmed a 12 bp fee on each side.");
    return say("Waiting for the fee evidence.");
  });
  const studio = await openStudio(fixture, model, "continue-planned-work");
  try {
    const entry = await studio.conversations.create("Durable continuation", { autoTitle: false });
    const owner = conversationId(entry.id)!;
    const parent = await studio.conversations.conversation(entry.id);
    await studio.conversations.send(entry.id, "Confirm the unavailable fee");
    const work = () => studio.harness.snapshot(WorkDoc, owner, BG);
    const before = await until(async () => {
      const unit = (await work())?.units.u1;
      return unit?.status === "waiting_input" && unit.resultRef ? unit : undefined;
    }, "the Work awaiting its user");
    const question = (await studio.harness.snapshot(UnitInfoDoc, conversationId(before.conversation)!, BG))!.question!;
    await studio.conversations.update(entry.id, { decisions: "plan" });
    await assert.rejects(studio.extensions.work.send(studio.harness, parent, "u1", "12 bp on each side", false, BG, question.id), /needs the user's approval/);
    assert.equal((await work())?.units.u1?.supervisor, before.supervisor);
    assert.equal((await studio.harness.snapshot(UnitInfoDoc, conversationId(before.conversation)!, BG))?.question?.answered, false);
    await studio.conversations.update(entry.id, { decisions: "auto" });
    await studio.extensions.work.send(studio.harness, parent, "u1", "12 bp on each side", false, BG, question.id);
    const after = await until(async () => {
      const unit = (await work())?.units.u1;
      return unit?.status === "done" ? unit : undefined;
    }, "continuation with the answer");
    assert.equal(after.conversation, before.conversation);
    assert.equal(after.attempt, before.attempt);
    assert.notEqual(after.supervisor, before.supervisor);
    assert.equal(Object.keys((await work())!.units).length, 1);
    assert.equal((await work())?.started?.reduce((total, entry) => total + entry.units, 0), 1);
    assert.equal(after.publications?.length, 2);
    const oldResult = await readWorkResultPublication(studio.harness, entry.id, before.resultRef!.entry, "u1", BG);
    const newResult = await readWorkResultPublication(studio.harness, entry.id, after.resultRef!.entry, "u1", BG);
    assert.match(oldResult.text, /What exact private fee/);
    assert.equal(oldResult.status, "waiting_input");
    assert.equal(newResult.status, "done");
    assert.match(newResult.text, /12 bp fee on each side/);
  } finally { await studio.close(); await fixture.close(); }
});

if (!process.argv[2]) test("configured Teams respect the Team owner's pool limits", { timeout: 35_000 }, async () => {
  const fixture = await startEngine();
  const studio = await openStudio(fixture, scriptedModels(({ last, text }) => {
    if (last.role === "user" && text === "Set the Team plan") return call("plan_set", {
      goal: "Check two assessments",
      steps: [{ id: "compare", title: "Compare independent assessments", assignee: { kind: "team", topology: "diverge" },
        dispatch: { objective: "Check the two independent assessments against the supplied evidence.", budget: { tool_calls: 1601 } } }],
    });
    if (last.role === "toolResult" && last.toolName === "plan_set") return call("team_start", {
      plan: "p1", step: "compare", title: "Compare assessments", question: "Check the two independent assessments against evidence.",
      topology: "diverge", kind: "work",
    });
    return say("Recorded the available result.");
  }), "team-plan-budget");
  try {
    const entry = await studio.conversations.create("Team pool admission", { autoTitle: false });
    const parent = await studio.conversations.conversation(entry.id);
    await studio.conversations.send(entry.id, "Set the Team plan");
    await studio.harness.waitForIdle(BG);
    const refusals = (await parent.context(BG)).messages.filter(message => message.role === "toolResult" && message.toolName === "team_start");
    assert.ok(refusals.some(message => message.role === "toolResult" && message.isError && /1600/.test(JSON.stringify(message.content))));
    const dispatch = await until(async () => {
      const page = await studio.harness.commit(tx => tx.scanTasks({ conversationId: parent.id, background: true }, 100), BG);
      return page.items.find(task => task.kind === "raqs.plan-dispatch" && task.state.status === "terminal");
    }, "the durable Team budget refusal");
    assert.match(JSON.stringify(dispatch), /1600/);
    assert.equal(Object.keys((await studio.harness.snapshot(WorkDoc, parent.id, BG))?.units ?? {}).length, 0);
  } finally { await studio.close(); await fixture.close(); }
});
