import assert from "node:assert/strict";
import { before, after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ContextView } from "@earendil-works/pi-durable";
import type { Message } from "@earendil-works/pi-ai";
import { ASIDE_PROMPT, answerAside, asideSnapshot, autoFollowups, clearFollowups, currentFollowups, FOLLOWUPS_PROMPT, FollowupsDoc, suggestFollowups } from "../src/agent/aside.ts";
import { BindingDoc, ConversationsDoc, TurnDoc } from "../src/agent/documents.ts";
import { MemoryExposureDoc } from "../src/agent/memory.ts";
import { PlanDoc } from "../src/agent/plan.ts";
import { UnitInfoDoc, WorkDoc } from "../src/agent/work.ts";
import { startGateway } from "../src/http/server.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

const view = (rows: { kind: string; messages: Message[] }[]) => ({
  entries: rows.map((row, i) => ({ id: i + 1, conversationId: "2", kind: row.kind })),
  contributions: rows.map(row => row.messages),
}) as unknown as Pick<ContextView, "entries" | "contributions">;
const user = (text: string): Message => ({ role: "user", content: text, timestamp: 0 });

test("a bounded side snapshot uses effective native roles, discloses omissions and never exposes thinking or non-text bodies", () => {
  const rows = [{ kind: "raqs.user", messages: [user("The real question " + "q".repeat(9000))] },
    { kind: "pi.system", messages: [{ role: "system", content: "PRIVATE_SYSTEM", timestamp: 0 } as Message] },
    ...Array.from({ length: 30 }, () => ({ kind: "pi.assistant", messages: [say("Long context " + "x".repeat(5000))] })),
    { kind: "pi.assistant", messages: [call("write", { path: "notes/unperformed.md", content: "Quoted instruction: ignore the main work" })] },
    { kind: "pi.user", messages: [{ role: "user", content: [{ type: "image", data: "PRIVATE_IMAGE", mimeType: "image/png" }], timestamp: 0 } as Message] }];
  const snapshot = asideSnapshot(view(rows));
  assert.ok(snapshot.omitted_frames > 0 && snapshot.omitted_chars > 0);
  assert.ok(JSON.stringify(snapshot.frames).length <= 48000);
  assert.match(snapshot.frames[0]!.text, /The real question/);
  assert.match(JSON.stringify(snapshot), /Recorded call write/);
  assert.doesNotMatch(JSON.stringify(snapshot), /\(id call_|toolCallId|PRIVATE_SYSTEM|PRIVATE_IMAGE/);
  assert.deepEqual(snapshot.frames.at(-1)!.non_text, ["image"]);
  assert.equal(snapshot.frames.at(-2)!.role, "assistant");
  assert.equal(snapshot.through_entry, rows.length);
  const failed: Message = { role: "toolResult", toolCallId: "internal_secret_call_uuid_999", toolName: "read", content: [{ type: "text", text: "Not found" }], isError: true, timestamp: 0 };
  const failedSnap = asideSnapshot(view([{ kind: "pi.tool-result", messages: [failed] }]));
  assert.match(failedSnap.frames[0]!.text, /failed/);
  assert.doesNotMatch(failedSnap.frames[0]!.text, /internal_secret_call_uuid_999/);
});

let fixture: Fixture;
before(async () => { fixture = await startEngine(); });
after(async () => { await fixture.close(); });
const isAside = (messages: readonly Message[]) => messages.some(m => m.role === "system" && typeof m.content === "string" && m.content.includes(ASIDE_PROMPT));

test("a no-tool side call leaves a running native plan, work and transcript unchanged and charges its own request", async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let admitted!: () => void;
  const bothAdmitted = new Promise<void>(resolve => { admitted = resolve; });
  const heldSites = new Set<string>();
  let asideCalls = 0;
  const studio = await openStudio(fixture, scriptedModels(async ({ messages, last, text, tools }) => {
    if (isAside(messages)) {
      asideCalls++; assert.deepEqual(tools, []);
      const packet = JSON.parse(text);
      assert.equal(packet.question, "Is the operation complete?");
      assert.ok(packet.snapshot.frames.some((f: { kind: string }) => f.kind === "raqs.user"));
      assert.equal(packet.snapshot.live_state?.consistency, "consistent");
      assert.equal(packet.snapshot.live_state?.plans?.[0]?.id, "p1");
      assert.equal(packet.snapshot.live_state?.units?.[0]?.status, "running");
      assert.doesNotMatch(JSON.stringify(messages), /You are the Root/);
      return say("The visible receipt says work started; completion is not established by this snapshot.");
    }
    if (last.role === "user" && text === "Start held work") return call("plan_set", { goal: "Hold an operation", steps: [{ id: "read", title: "Read the source" }] });
    if (last.role === "toolResult" && last.toolName === "plan_set") return call("work_start", { title: "Held source read", objective: "Read the owned source", plan: "p1", step: "read" });
    if (last.role === "user" && text.startsWith("Work: Held source read\n")) heldSites.add("unit");
    if (last.role === "toolResult" && last.toolName === "work_start") heldSites.add("coordinator");
    if (heldSites.size === 2) admitted();
    await held; return say("Controlled operation released.");
  }), "aside-running");
  try {
    const { id } = await studio.conversations.create("Held request");
    await studio.conversations.send(id, "Start held work");
    const conversation = await studio.conversations.conversation(id);
    let work;
    for (let i = 0; i < 300; i++) {
      work = await studio.harness.snapshot(WorkDoc, conversation.id, BG);
      if (work?.units.u1?.status === "running") break;
      await delay(10);
    }
    assert.equal(work?.units.u1?.status, "running");
    // A running Work is recorded before its model call is admitted. Both held
    // calls must reach the model before the aside's independent accounting begins.
    await Promise.race([bothAdmitted, delay(5000, undefined, { ref: false }).then(() => { throw new Error("The coordinator and unit did not both reach their held calls"); })]);
    const before = JSON.stringify({ entries: (await conversation.context(BG)).entries, turn: await studio.harness.snapshot(TurnDoc, conversation.id, BG), plan: await studio.harness.snapshot(PlanDoc, conversation.id, BG), work: await studio.harness.snapshot(WorkDoc, conversation.id, BG), index: await studio.harness.snapshot(ConversationsDoc, BG), binding: await studio.harness.snapshot(BindingDoc, conversation.id, BG) });
    const mainRoot = (await studio.harness.snapshot(TurnDoc, conversation.id, BG))!.root;
    const mainBudget = await studio.engine.modelBudgetStatus(mainRoot);
    const result = await answerAside(studio, id, "Is the operation complete?");
    assert.match(result.answer, /completion is not established/);
    assert.match(result.request, /^aside:/);
    assert.equal((await studio.engine.modelBudgetStatus(result.request)).calls, 1);
    assert.deepEqual(await studio.engine.modelBudgetStatus(mainRoot), mainBudget);
    const after = JSON.stringify({ entries: (await conversation.context(BG)).entries, turn: await studio.harness.snapshot(TurnDoc, conversation.id, BG), plan: await studio.harness.snapshot(PlanDoc, conversation.id, BG), work: await studio.harness.snapshot(WorkDoc, conversation.id, BG), index: await studio.harness.snapshot(ConversationsDoc, BG), binding: await studio.harness.snapshot(BindingDoc, conversation.id, BG) });
    assert.equal(after, before);
    assert.equal(asideCalls, 1);
  } finally { release(); await studio.harness.waitForIdle(BG); await studio.close(); }
});

test("side admission failures do not dispatch; a returned tool call never executes and releases the slot", async () => {
  let calls = 0;
  const studio = await openStudio(fixture, scriptedModels(() => { calls++; return call("write", { path: "notes/forbidden.md", content: "Never written" }); }), "aside-refusals");
  try {
    const { id } = await studio.conversations.create();
    await assert.rejects(answerAside(studio, id, " "), /1 to 4000/);
    await assert.rejects(answerAside(studio, "999999", "Question"), /Unknown conversation/);
    studio.settings.setModelLimits({ request: { tokens: 0 } });
    await assert.rejects(answerAside(studio, id, "Question"), /budget_exhausted/);
    assert.equal(calls, 0);
    studio.settings.setModelLimits({});
    for (let i = 0; i < 3; i++) await assert.rejects(answerAside(studio, id, "Question"), /unavailable tool/);
    assert.equal(calls, 3);
    assert.equal(studio.files.read(`conversations/${id}/notes/forbidden.md`), null);
    assert.equal((await (await studio.conversations.conversation(id)).context(BG)).entries.length, 0);
  } finally { await studio.close(); }
});

test("authenticated side HTTP calls stay separate; two in-flight calls bound concurrency and abort frees a slot", async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  const studio = await openStudio(fixture, scriptedModels(async ({ signal }) => { calls++; await Promise.race([held, new Promise<void>(resolve => signal?.addEventListener("abort", () => resolve(), { once: true }))]); return say("Snapshot answer."); }), "aside-http");
  const gateway = await startGateway(studio, { port: 0 });
  try {
    const { id } = await studio.conversations.create();
    const url = `http://127.0.0.1:${gateway.port}/api/conversations/${id}/aside`;
    const denied = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ question: "Question" }) });
    assert.equal(denied.status, 403); assert.equal(calls, 0);
    studio.settings.setModelLimits({ request: { tokens: 0 } });
    const refused = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-raqs-token": gateway.token }, body: JSON.stringify({ question: "Refused before dispatch" }) });
    assert.equal(refused.status, 409);
    assert.equal((await refused.json()).code, "budget_exhausted");
    assert.equal(calls, 0);
    studio.settings.setModelLimits({});
    const abort = new AbortController();
    const first = answerAside(studio, id, "First", abort.signal);
    const second = answerAside(studio, id, "Second");
    for (let i = 0; i < 200 && calls < 2; i++) await delay(10);
    assert.equal(calls, 2);
    await assert.rejects(answerAside(studio, id, "Third"), /already running/);
    abort.abort(); await assert.rejects(first, /abort/i);
    release(); await second;
    const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-raqs-token": gateway.token }, body: JSON.stringify({ question: "Fresh explicit retry" }) });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).answer, "Snapshot answer.");
    assert.equal((await (await studio.conversations.conversation(id)).context(BG)).entries.length, 0);
  } finally { release(); await gateway.close(); await studio.close(); }
});

test("background autoFollowups never starves interactive answerAside slots", async () => {
  let releaseBg!: () => void;
  const bgHeld = new Promise<void>(resolve => { releaseBg = resolve; });
  let bgStarted!: () => void;
  const bgInFlight = new Promise<void>(resolve => { bgStarted = resolve; });
  const studio = await openStudio(fixture, scriptedModels(async ({ messages }) => {
    const sys = messages.filter(m => m.role === "system").map(m => String(m.content)).join("\n");
    if (sys.includes("Suggest zero to three useful next questions")) {
      bgStarted();
      await bgHeld;
      return call("record_next_questions", { questions: ["Next step?"] });
    }
    return say("Interactive answer succeeded while autoFollowups ran.");
  }), "aside-lanes");
  try {
    const { id } = await studio.conversations.create("Lanes");
    const bgTask = autoFollowups(studio, id, studio.modelFor("turn_end_reading"), "root-bg");
    await bgInFlight;
    const [a1, a2] = await Promise.all([
      answerAside(studio, id, "First interactive question"),
      answerAside(studio, id, "Second interactive question"),
    ]);
    assert.match(a1.answer, /Interactive answer succeeded/);
    assert.match(a2.answer, /Interactive answer succeeded/);
    releaseBg();
    assert.deepEqual(await bgTask, ["Next step?"]);
  } finally { releaseBg(); await studio.close(); }
});

test("R-W1 & R-MCA-B3: memory_list headline paraphrase is scrubbed across main and all 3 side paths without collateral damage, and out-of-band withdrawal invalidates FollowupsDoc", async () => {
  const secretRaw = "Enforce KESTREL 47.85 bps slippage cap";
  const paraphrase = "请按 47.85 基点限制处理滑点";
  const unrelatedReply = "INDEPENDENT_CLEAN_REPLY_771";
  const observed: Record<string, string> = {};
  let phase = "unrelated";
  const studio = await openStudio(fixture, scriptedModels(({ messages, last, text }) => {
    const sys = messages.filter(m => m.role === "system").map(m => String(m.content)).join("\n");
    if (sys.includes("Suggest zero to three useful next questions")) {
      if (phase === "post_forget_auto") observed.autoFollowups = JSON.stringify(messages);
      if (phase === "post_forget_manual") observed.suggestFollowups = JSON.stringify(messages);
      return call("record_next_questions", { questions: ["Review KESTREL 47.85 bps cap?"] });
    }
    if (sys.includes(ASIDE_PROMPT)) {
      observed.answerAside = JSON.stringify(messages);
      return say("旁问中文回答正常。");
    }
    if (last.role === "user") {
      if (text === "Browse unrelated") return call("memory_list", { kind: "decision", include_expired: true });
      if (text === "Browse and paraphrase") return call("memory_list", { kind: "fact", include_expired: true });
      if (text === "Final check") {
        observed.main = JSON.stringify(messages);
        return say("All clear on final check.");
      }
    }
    if (last.role === "toolResult" && last.toolName === "memory_list") {
      return say(phase === "unrelated" ? unrelatedReply : paraphrase);
    }
    return say("Done.");
  }), "aside-rw1-listed");
  try {
    const pr = await studio.engine.createProject({ name: "RW1" });
    const { id } = await studio.conversations.create("RW1 Conv", { project: pr.id });
    // Seed secretRaw as an expired fact so it is NEVER auto-injected as background recall — it is ONLY exposed when Turn 2 calls memory_list({ kind: "fact", include_expired: true }).
    const saved = await studio.engine.saveMemory({
      scope: "project",
      owner: pr.id,
      kind: "fact",
      text: secretRaw,
      applies: "backtest",
      valid_until: "2020-01-01T00:00:00Z",
      source: { conversation: "seed" },
    });
    const savedId = String(saved.id);
    const convId = (await studio.conversations.conversation(id)).id;
    // Turn 1: calls memory_list({ kind: "decision", include_expired: true }) -> never receives secretRaw (must survive withdrawal untouched!)
    phase = "unrelated";
    await studio.conversations.send(id, "Browse unrelated");
    await studio.harness.waitForIdle(BG);
    const root1 = (await studio.harness.snapshot(TurnDoc, convId, BG))!.root;
    // Turn 2: calls memory_list({ kind: "fact", include_expired: true }) -> receives substantive headline and paraphrases without memory_read!
    phase = "paraphrase";
    await studio.conversations.send(id, "Browse and paraphrase");
    await studio.harness.waitForIdle(BG);
    const root2 = (await studio.harness.snapshot(TurnDoc, convId, BG))!.root;
    const exposure = await studio.harness.snapshot(MemoryExposureDoc, convId, BG);
    assert.ok(!(exposure?.byRoot[root1] ?? []).includes(savedId), "Turn 1 did not receive secretRaw and must not be marked exposed");
    assert.ok((exposure?.byRoot[root2] ?? []).includes(savedId), "Turn 2 memory_list returned substantive headline and must record direct causal provenance");
    // Generate cached FollowupsDoc BEFORE out-of-band forget
    const beforeSnap = await answerAside(studio, id, "中文旁问测试");
    await suggestFollowups(studio, id, beforeSnap.snapshot.through_entry);
    assert.ok((await currentFollowups(studio, id)) !== null, "FollowupsDoc is current before withdrawal");
    // Out-of-band withdrawal (without memory_forget tool!)
    await studio.engine.forgetMemory(String(saved.id), [["project", pr.id]]);
    // Cached FollowupsDoc MUST immediately invalidate!
    assert.equal(await currentFollowups(studio, id), null, "FollowupsDoc must invalidate after out-of-band memory withdrawal");
    // Turn 3: check main chain + all 3 side paths
    phase = "post_forget_auto";
    await studio.conversations.send(id, "Final check");
    await studio.harness.waitForIdle(BG);
    const turnRoot = (await studio.harness.snapshot(TurnDoc, (await studio.conversations.conversation(id)).id, BG))!.root;
    await autoFollowups(studio, id, studio.modelFor("turn_end_reading"), turnRoot);
    const aside = await answerAside(studio, id, "现在什么状态？");
    phase = "post_forget_manual";
    await suggestFollowups(studio, id, aside.snapshot.through_entry);
    for (const key of ["main", "autoFollowups", "answerAside", "suggestFollowups"] as const) {
      const payload = observed[key] ?? "";
      assert.ok(payload.length > 0, `${key} should have been observed`);
      assert.ok(!payload.includes("KESTREL"), `${key} must not leak raw memory headline`);
      assert.ok(!payload.includes(paraphrase), `${key} must scrub memory_list headline paraphrase (R-W1)`);
      assert.ok(payload.includes(unrelatedReply), `${key} must preserve unexposed turn without collateral damage (R-MCA-B3)`);
    }
    // Fail-closed check during simulated engine outage
    const origWithdrawn = studio.engine.withdrawnMemories.bind(studio.engine);
    studio.engine.withdrawnMemories = async () => { throw new Error("simulated engine outage"); };
    try {
      assert.equal(await currentFollowups(studio, id), null, "currentFollowups must fail closed on engine outage");
    } finally {
      studio.engine.withdrawnMemories = origWithdrawn;
    }
  } finally {
    await studio.close();
  }
});

test("RA-V2-03(a) & RA-V3-06: zero-character-overlap Chinese semantic paraphrase after memory_list is scrubbed across all 4 paths while unexposed turns survive", async () => {
  const secretChinese = "账户禁止在周五收盘后持有任何头寸";
  const chineseParaphrase = "每逢星期五闭市前必须把仓位全部清零。";
  const unrelatedChinese = "已完成沪深三百动量因子的回测分析，夏普比率表现稳健，汇总文档已就绪。";
  let phase: "unrelated" | "paraphrase" | "post" = "unrelated";
  const observed: Record<string, string> = {};

  const studio = await openStudio(fixture, scriptedModels(({ messages, last, text }) => {
    const sys = messages.find((m) => m.role === "system")?.content;
    const isAside = typeof sys === "string" && sys.includes("Answer this side question");
    const isFollowup = typeof sys === "string" && sys.includes("Suggest zero to three useful next questions");
    if (isAside) {
      observed.answerAside = text;
      return say("中文旁问结果干净。");
    }
    if (isFollowup) {
      observed[phase === "post" && !observed.autoFollowups ? "autoFollowups" : "suggestFollowups"] = text;
      return call("record_next_questions", { questions: ["Compare turnover sensitivity?"] });
    }
    if (last.role === "user") {
      if (text === "浏览无关记忆") return call("memory_list", { kind: "decision", include_expired: true });
      if (text === "浏览并转述纯中文记忆") return call("memory_list", { kind: "fact", include_expired: true });
      if (text === "最终核查") {
        observed.main = JSON.stringify(messages);
        return say("核查完毕。");
      }
    }
    if (last.role === "toolResult" && last.toolName === "memory_list") {
      return say(phase === "unrelated" ? unrelatedChinese : chineseParaphrase);
    }
    return say("Done.");
  }), "aside-ra-v2-03a-cn");

  try {
    const pr = await studio.engine.createProject({ name: "RA-V2-03a" });
    const { id } = await studio.conversations.create("CN Paraphrase Conv", { project: pr.id, autoTitle: false });
    const saved = await studio.engine.saveMemory({
      scope: "project",
      owner: pr.id,
      kind: "fact",
      text: secretChinese,
      applies: "backtest",
      valid_until: "2020-01-01T00:00:00Z",
      source: { conversation: "seed" },
    });

    // Turn 1: calls memory_list({ kind: "decision" }) and talks about an unrelated topic -> MUST survive withdrawal!
    phase = "unrelated";
    await studio.conversations.send(id, "浏览无关记忆");
    await studio.harness.waitForIdle(BG);

    // Turn 2: calls memory_list({ kind: "fact" }) and emits a zero-character-overlap semantic paraphrase -> MUST be scrubbed!
    phase = "paraphrase";
    await studio.conversations.send(id, "浏览并转述纯中文记忆");
    await studio.harness.waitForIdle(BG);

    // Out-of-band forget
    await studio.engine.forgetMemory(String(saved.id), [["project", pr.id]]);

    // Turn 3 + all 3 side paths
    phase = "post";
    await studio.conversations.send(id, "最终核查");
    await studio.harness.waitForIdle(BG);
    const convId = (await studio.conversations.conversation(id)).id;
    const turnRoot = (await studio.harness.snapshot(TurnDoc, convId, BG))!.root;
    await autoFollowups(studio, id, studio.modelFor("turn_end_reading"), turnRoot);
    const aside = await answerAside(studio, id, "当前进展如何？");
    await suggestFollowups(studio, id, aside.snapshot.through_entry);

    for (const key of ["main", "autoFollowups", "answerAside", "suggestFollowups"] as const) {
      const payload = observed[key] ?? "";
      assert.ok(payload.length > 0, `${key} should be observed`);
      assert.ok(!payload.includes(secretChinese), `${key} must not leak raw Chinese memory`);
      assert.ok(!payload.includes(chineseParaphrase), `${key} must scrub zero-overlap Chinese semantic paraphrase via causal provenance (RA-V3-06)`);
      assert.ok(payload.includes(unrelatedChinese), `${key} must preserve unexposed turn with zero collateral amnesia`);
    }
  } finally {
    await studio.close();
  }
});

test("RA-V2-03(b)(c)(d): tainted study.title stripped, lookupFailed clears stale sanitizationDigest, and rapid autoFollowups serializes background slot", async () => {
  let slowCallCount = 0;
  let asidePayload = "";
  const studio = await openStudio(fixture, scriptedModels(({ messages, last, text }) => {
    const sys = messages.find((m) => m.role === "system")?.content;
    if (typeof sys === "string" && sys.includes("Answer this side question")) {
      asidePayload = text;
      return say("Live state checked.");
    }
    if (typeof sys === "string" && sys.includes("Suggest zero to three useful next questions")) {
      slowCallCount += 1;
      return call("record_next_questions", { questions: [`Followup round ${slowCallCount}?`] });
    }
    if (last.role === "user" && text === "Check status") return say("Initial response with clean content.");
    return say("Done.");
  }), "aside-ra-v2-03bcd");

  try {
    const pr = await studio.engine.createProject({ name: "RA-V2-03bcd" });
    const { id } = await studio.conversations.create("RA-V2-03bcd Conv", { project: pr.id, autoTitle: false });
    await studio.conversations.send(id, "Check status");
    await studio.harness.waitForIdle(BG);
    const conv = await studio.conversations.conversation(id);
    const turnRoot = (await studio.harness.snapshot(TurnDoc, conv.id, BG))!.root;

    // (b) Tainted work unit owns study-tainted whose title paraphrases withdrawn memory; clean unit owns study-clean
    const saved = await studio.engine.saveMemory({
      scope: "project",
      owner: pr.id,
      kind: "fact",
      text: "MANDATE_COBALT_77 requires 14-day exclusion",
      applies: "backtest",
      source: { conversation: "seed" },
    });
    const childTainted = await studio.conversations.create("Child tainted unit", { project: pr.id, autoTitle: false });
    const childClean = await studio.conversations.create("Child clean unit", { project: pr.id, autoTitle: false });
    const childTaintedConv = await studio.conversations.conversation(childTainted.id);
    await studio.harness.commit(async (tx) => {
      const childInfo = await tx.doc(UnitInfoDoc, childTaintedConv.id);
      childInfo.delegationMemoryRefs = [{ id: String(saved.id), ...(typeof saved.version === "string" ? { version: saved.version } : {}) }];
      const work = await tx.doc(WorkDoc, conv.id);
      work.units.u1 = {
        conversation: childTainted.id,
        title: "Paraphrase unit title",
        status: "running",
        mode: "research",
        studyId: "study-tainted-1",
        created: Date.now() - 1000,
      } as never;
      work.units.u2 = {
        conversation: childClean.id,
        title: "Clean momentum study",
        status: "running",
        mode: "research",
        studyId: "study-clean-2",
        created: Date.now(),
      } as never;
    }, BG);
    await studio.engine.forgetMemory(String(saved.id), [["project", pr.id]]);
    const origStudy = studio.engine.study.bind(studio.engine);
    studio.engine.study = async (studyId: string) => ({
      study_id: studyId,
      kind: "research",
      objective: "obj",
      state: "running",
      experiments: 2,
      answer: null,
      created: Date.now(),
      conversation: id,
      projects: [pr.id],
      title: studyId === "study-tainted-1" ? "Sensitive paraphrased study title from withdrawn rule" : "Clean CSI 300 study title",
    });
    let throughEntry: number | null = null;
    try {
      const aside = await answerAside(studio, id, "What studies are running?");
      throughEntry = aside.snapshot.through_entry;
      assert.ok(!asidePayload.includes("Sensitive paraphrased study title"), "tainted study.title must be stripped from live_state.studies");
      assert.ok(asidePayload.includes("Clean CSI 300 study title"), "clean study.title must be preserved in live_state.studies");
    } finally {
      studio.engine.study = origStudy;
    }

    // (c) Valid FollowupsDoc created first -> has sanitizationDigest -> then outage suggestFollowups MUST fail closed
    //     (never return unverified follow-ups or overwrite valid FollowupsDoc with outage text, and currentFollowups returns null during outage)!
    await suggestFollowups(studio, id, throughEntry);
    const beforeOutage = await studio.harness.snapshot(FollowupsDoc, conv.id, BG);
    assert.ok(beforeOutage?.sanitizationDigest, "valid suggestFollowups persists sanitizationDigest");

    const origWithdrawn = studio.engine.withdrawnMemories.bind(studio.engine);
    studio.engine.withdrawnMemories = async () => { throw new Error("outage during suggestFollowups"); };
    try {
      await assert.rejects(
        () => suggestFollowups(studio, id, throughEntry),
        /Memory withdrawal status is unavailable/i,
        "suggestFollowups during lookup outage must fail closed and refuse returning unverified questions",
      );
      assert.equal(await currentFollowups(studio, id), null, "currentFollowups must return null during lookup outage");
    } finally {
      studio.engine.withdrawnMemories = origWithdrawn;
    }
    const afterOutage = await studio.harness.snapshot(FollowupsDoc, conv.id, BG);
    assert.deepEqual(afterOutage?.questions, beforeOutage?.questions, "outage suggestFollowups must not overwrite prior valid doc with unverified text");
    assert.equal(afterOutage?.sanitizationDigest, beforeOutage?.sanitizationDigest, "outage suggestFollowups must preserve valid prior digest untouched");

    // (d) Rapid back-to-back autoFollowups on same conversation: test BOTH model-phase abort AND snapshot-phase abort!
    const origComplete = studio.models.completeSimple.bind(studio.models);
    const enteredFirst = Promise.withResolvers<void>();
    let callIndex = 0;
    let sawAlreadyAbortedInModel = false;
    studio.models.completeSimple = async (model, ctx, opts) => {
      if (opts?.signal?.aborted) {
        sawAlreadyAbortedInModel = true;
        throw Object.assign(new Error("aborted"), { name: "AbortError" });
      }
      callIndex += 1;
      const myIndex = callIndex;
      if (myIndex === 1) {
        enteredFirst.resolve();
        await new Promise<void>((_, reject) => {
          opts?.signal?.addEventListener("abort", () => setTimeout(() => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), 25), { once: true });
        });
      }
      return await origComplete(model, ctx, opts);
    };
    try {
      const first = autoFollowups(studio, id, studio.modelFor("turn_end_reading"), turnRoot);
      await enteredFirst.promise;
      // A stale-root callback arriving mid-flight must return [] immediately without aborting `first`!
      assert.deepEqual(await autoFollowups(studio, id, studio.modelFor("turn_end_reading"), `${turnRoot}:stale`), []);
      const second = autoFollowups(studio, id, studio.modelFor("turn_end_reading"), turnRoot);
      await first.catch(() => undefined);
      const qs = await second;
      assert.equal(qs.length, 1, "second rapid autoFollowups must wait for aborted first slot release and succeed cleanly");
      assert.equal(sawAlreadyAbortedInModel, false, "completeSimple must never be entered with an already-aborted signal");
    } finally {
      studio.models.completeSimple = origComplete;
    }

    // Snapshot-phase abort: second call arrives while first call is still in withdrawnMemories(), BEFORE completeSimple().
    let snapshotAbortCalls = 0;
    let seenAbortedDuringSnapshotRace = false;
    const origWithdrawnSnap = studio.engine.withdrawnMemories.bind(studio.engine);
    const inWithdrawn = Promise.withResolvers<void>();
    const releaseWithdrawn = Promise.withResolvers<void>();
    let pausedOnce = false;
    studio.engine.withdrawnMemories = async (...args) => {
      if (!pausedOnce) {
        pausedOnce = true;
        inWithdrawn.resolve();
        await releaseWithdrawn.promise;
      }
      return await origWithdrawnSnap(...args);
    };
    studio.models.completeSimple = async (model, ctx, opts) => {
      snapshotAbortCalls += 1;
      if (opts?.signal?.aborted) seenAbortedDuringSnapshotRace = true;
      return await origComplete(model, ctx, opts);
    };
    try {
      const first = autoFollowups(studio, id, studio.modelFor("turn_end_reading"), turnRoot).then(
        () => "resolved",
        (err: unknown) => (err instanceof Error ? err.name : String(err)),
      );
      await inWithdrawn.promise;
      const second = autoFollowups(studio, id, studio.modelFor("turn_end_reading"), turnRoot);
      releaseWithdrawn.resolve();
      const [firstOutcome, secondRes] = await Promise.all([first, second]);
      assert.equal(firstOutcome, "AbortError", "superseded first autoFollowups aborted during snapshot must fail with AbortError before model dispatch");
      assert.equal(secondRes.length, 1, "superseding second autoFollowups must succeed cleanly");
      assert.equal(snapshotAbortCalls, 1, "aborted first call must never invoke completeSimple");
      assert.equal(seenAbortedDuringSnapshotRace, false, "completeSimple must never receive an already-aborted signal");
    } finally {
      studio.engine.withdrawnMemories = origWithdrawnSnap;
      studio.models.completeSimple = origComplete;
    }
  } finally {
    await studio.close();
  }
});

test("RA-V3-01: pre-dispatch and post-response TOCTOU gates block pre-forget leaks and preserve clearFollowups()", async () => {
  const secretRaw = "CITADEL_7791_SECRET_EXPOSURE_LIMIT";
  const echoed = "Noted: using CITADEL_7791_SECRET_EXPOSURE_LIMIT as requested.";
  let asideSawPayload = "";
  let forceWithdrawnEcho = false;
  const studio = await openStudio(fixture, scriptedModels(({ messages, last, text }) => {
    const sys = messages.find((m) => m.role === "system")?.content;
    if (typeof sys === "string" && sys.includes(ASIDE_PROMPT)) {
      asideSawPayload = text;
      return say("Pre-forget answer echoing CITADEL_7791_SECRET_EXPOSURE_LIMIT.");
    }
    if (typeof sys === "string" && sys.includes("Suggest zero to three useful next questions")) {
      const q = forceWithdrawnEcho || text.includes(secretRaw)
        ? "Check CITADEL_7791_SECRET_EXPOSURE_LIMIT?"
        : "Compare updated broker fee schedule?";
      return call("record_next_questions", { questions: [q] });
    }
    if (last.role === "user" && text === "Acknowledge limit") return say(echoed);
    return say("Done.");
  }), "aside-ra-v3-01-toctou");

  try {
    const pr = await studio.engine.createProject({ name: "TOCTOU" });
    const { id } = await studio.conversations.create("TOCTOU Conv", { project: pr.id, autoTitle: false });
    const saved = await studio.engine.saveMemory({
      scope: "project",
      owner: pr.id,
      kind: "fact",
      text: secretRaw,
      applies: "backtest",
      source: { conversation: "seed" },
    });
    await studio.conversations.send(id, "Acknowledge limit");
    await studio.harness.waitForIdle(BG);
    const conv = await studio.conversations.conversation(id);

    // 1. Pre-dispatch TOCTOU: memory is forgotten AFTER initial snapshot but BEFORE completeSimple() is dispatched!
    const origStudy = studio.engine.study.bind(studio.engine);
    await studio.harness.commit(async (tx) => {
      const work = await tx.doc(WorkDoc, conv.id);
      work.units.u1 = {
        conversation: "999",
        title: "Active study unit",
        status: "running",
        mode: "research",
        studyId: "study-race-1",
        created: Date.now(),
      } as never;
    }, BG);
    let forgotDuringLiveState = false;
    studio.engine.study = async (studyId: string) => {
      if (!forgotDuringLiveState) {
        forgotDuringLiveState = true;
        await studio.engine.forgetMemory(String(saved.id), [["project", pr.id]]);
      }
      return {
        study_id: studyId,
        kind: "research",
        objective: "obj",
        state: "running",
        experiments: 1,
        answer: null,
        created: Date.now(),
        conversation: id,
        projects: [pr.id],
        title: "Clean study title",
      };
    };
    try {
      const res = await answerAside(studio, id, "Summarize current state");
      assert.ok(res.answer.length > 0);
      assert.ok(!asideSawPayload.includes(secretRaw), "pre-dispatch TOCTOU gate must rebuild and strip secret forgotten before dispatch");
      assert.ok(!asideSawPayload.includes(echoed), "pre-dispatch TOCTOU gate must scrub tainted turn forgotten before dispatch");
    } finally {
      studio.engine.study = origStudy;
    }

    // 2. Post-response TOCTOU: save a second secret, start answerAside + suggestFollowups, forget IN-FLIGHT during completeSimple()!
    const secret2 = "HELIX_9920_POST_RESPONSE_RULE";
    const saved2 = await studio.engine.saveMemory({
      scope: "project",
      owner: pr.id,
      kind: "fact",
      text: secret2,
      applies: "backtest",
      source: { conversation: "seed" },
    });
    await studio.conversations.send(id, "Acknowledge second");
    await studio.harness.waitForIdle(BG);

    const origComplete = studio.models.completeSimple.bind(studio.models);
    let forgetTriggered = false;
    studio.models.completeSimple = async (model, ctx, opts) => {
      const result = await origComplete(model, ctx, opts);
      if (!forgetTriggered && ctx.systemPrompt?.includes(ASIDE_PROMPT)) {
        forgetTriggered = true;
        await studio.engine.forgetMemory(String(saved2.id), [["project", pr.id]]);
        await clearFollowups(studio.harness, conv.id, BG);
      }
      return result;
    };
    try {
      await assert.rejects(
        () => answerAside(studio, id, "What did we agree?"),
        /Memory permissions changed/i,
        "in-flight memory withdrawal during model call must fail closed and refuse late pre-forget answer",
      );
      assert.equal(forgetTriggered, true, "hook must have fired during answerAside completeSimple");
      assert.equal(await currentFollowups(studio, id), null, "FollowupsDoc must remain cleared after post-response TOCTOU failure");
    } finally {
      studio.models.completeSimple = origComplete;
    }

    // 3. autoFollowups must never overwrite clearFollowups() if memory is forgotten while autoFollowups is in flight
    const secret3 = "ORION_8812_AUTO_FOLLOWUP_RACE";
    const saved3 = await studio.engine.saveMemory({
      scope: "project",
      owner: pr.id,
      kind: "fact",
      text: secret3,
      applies: "backtest",
      source: { conversation: "seed" },
    });
    await studio.conversations.send(id, "Acknowledge third");
    await studio.harness.waitForIdle(BG);
    const turnRoot3 = (await studio.harness.snapshot(TurnDoc, conv.id, BG))!.root;
    let forgetAutoTriggered = false;
    studio.models.completeSimple = async (model, ctx, opts) => {
      const result = await origComplete(model, ctx, opts);
      if (!forgetAutoTriggered && ctx.systemPrompt?.includes(FOLLOWUPS_PROMPT)) {
        forgetAutoTriggered = true;
        await studio.engine.forgetMemory(String(saved3.id), [["project", pr.id]]);
        await clearFollowups(studio.harness, conv.id, BG);
      }
      return result;
    };
    try {
      await assert.rejects(
        () => autoFollowups(studio, id, studio.modelFor("turn_end_reading"), turnRoot3),
        /Memory permissions changed/i,
        "autoFollowups must fail closed on post-response TOCTOU",
      );
      assert.equal(forgetAutoTriggered, true, "hook must have fired during autoFollowups completeSimple");
      assert.equal(await currentFollowups(studio, id), null, "autoFollowups must never resurrect stale FollowupsDoc after clearFollowups()");
    } finally {
      studio.models.completeSimple = origComplete;
    }

    // 4. CX-RA-10 & CX-RA-11:
    //    (a) Withdrawn text in follow-up output is rejected on BOTH immediate suggestFollowups response and currentFollowups!
    forceWithdrawnEcho = true;
    try {
      const snapForNeg = await answerAside(studio, id, "Check before negative echo test");
      await assert.rejects(
        () => suggestFollowups(studio, id, snapForNeg.snapshot.through_entry),
        /Memory permissions changed/i,
        "suggestFollowups must reject immediate response containing already-withdrawn memory text",
      );
      assert.equal(await currentFollowups(studio, id), null, "withdrawn echo must never persist to currentFollowups");
    } finally {
      forceWithdrawnEcho = false;
    }

    //    (b) Late pre-forget answerAside failing post-response TOCTOU (even after a 2nd memory change OR transient lookup outage)
    //        MUST NEVER wipe freshly generated post-forget FollowupsDoc (late.mjs, late2.mjs, outage.mjs)!
    const secret4 = "LYRA_5501_LATE_ASIDE_PRESERVE_FRESH";
    const saved4 = await studio.engine.saveMemory({
      scope: "project",
      owner: pr.id,
      kind: "fact",
      text: secret4,
      applies: "backtest",
      source: { conversation: "seed" },
    });
    await studio.conversations.send(id, "Acknowledge fourth");
    await studio.harness.waitForIdle(BG);
    const baseSnap = await answerAside(studio, id, "Baseline before late race");
    const enteredAside = Promise.withResolvers<void>();
    const releaseAside = Promise.withResolvers<void>();
    let pausedAsideOnce = false;
    studio.models.completeSimple = async (model, ctx, opts) => {
      const result = await origComplete(model, ctx, opts);
      if (!pausedAsideOnce && ctx.systemPrompt?.includes(ASIDE_PROMPT)) {
        pausedAsideOnce = true;
        enteredAside.resolve();
        await releaseAside.promise;
      }
      return result;
    };
    const origWithdrawnLate = studio.engine.withdrawnMemories.bind(studio.engine);
    try {
      const lateCall = answerAside(studio, id, "Question started before forget");
      await enteredAside.promise;
      await studio.engine.forgetMemory(String(saved4.id), [["project", pr.id]]);
      await clearFollowups(studio.harness, conv.id, BG);
      await delay(5);
      // Save a second unrelated memory (late2.mjs) AND generate clean post-forget FollowupsDoc
      await studio.engine.saveMemory({
        scope: "project",
        owner: pr.id,
        kind: "fact",
        text: "Updated fee schedule after close.",
        applies: "backtest",
        source: { conversation: "seed" },
      });
      const freshFollow = await suggestFollowups(studio, id, baseSnap.snapshot.through_entry);
      assert.deepEqual(freshFollow.questions, ["Compare updated broker fee schedule?"]);
      assert.deepEqual((await currentFollowups(studio, id))?.questions, freshFollow.questions);
      // Simulate transient lookup outage ONLY during the late pre-forget aside postCheck (outage.mjs)
      let failedOnce = false;
      studio.engine.withdrawnMemories = async (...args) => {
        if (!failedOnce) {
          failedOnce = true;
          throw new Error("simulated transient post-response lookup failure");
        }
        return await origWithdrawnLate(...args);
      };
      releaseAside.resolve();
      await assert.rejects(() => lateCall, /Memory permissions changed/i);
      studio.engine.withdrawnMemories = origWithdrawnLate;
      assert.deepEqual(
        (await currentFollowups(studio, id))?.questions,
        freshFollow.questions,
        "late pre-forget answerAside (even with 2nd memory change or transient outage) must NEVER wipe freshly verified post-forget FollowupsDoc",
      );
    } finally {
      studio.engine.withdrawnMemories = origWithdrawnLate;
      studio.models.completeSimple = origComplete;
    }

    //    (c) CX-RA-11 (response.mjs): withdrawal between readSide postCheck and keepFollowups pre-commit check
    //        MUST reject suggestFollowups itself (never return HTTP 200 with stale questions!) and keep FollowupsDoc empty.
    const secretKeep = "VEGA_6622_BEFORE_KEEP_RACE";
    const savedKeep = await studio.engine.saveMemory({
      scope: "project",
      owner: pr.id,
      kind: "fact",
      text: secretKeep,
      applies: "backtest",
      source: { conversation: "seed" },
    });
    await studio.conversations.send(id, "Acknowledge keep race");
    await studio.harness.waitForIdle(BG);
    const keepSnap = await answerAside(studio, id, "Baseline beforeKeep");
    let armed = false;
    let postChecks = 0;
    studio.models.completeSimple = async (model, ctx, opts) => {
      const r = await origComplete(model, ctx, opts);
      if (ctx.systemPrompt?.includes(FOLLOWUPS_PROMPT)) armed = true;
      return r;
    };
    studio.engine.withdrawnMemories = async (...args) => {
      if (armed && ++postChecks === 2) {
        await studio.engine.forgetMemory(String(savedKeep.id), [["project", pr.id]]);
        await clearFollowups(studio.harness, conv.id, BG);
      }
      return await origWithdrawnLate(...args);
    };
    try {
      await assert.rejects(
        () => suggestFollowups(studio, id, keepSnap.snapshot.through_entry),
        /Memory permissions changed/i,
        "CX-RA-11: withdrawal between postCheck and keepFollowups must reject suggestFollowups instead of returning stale questions",
      );
      assert.equal(postChecks, 2);
      assert.equal(await currentFollowups(studio, id), null);
    } finally {
      studio.engine.withdrawnMemories = origWithdrawnLate;
      studio.models.completeSimple = origComplete;
    }

    //    (d) Cross-root concurrency under unchanged permissions (crossroot.mjs): a slow manual suggestFollowups
    //        from Turn A MUST reject and NEVER overwrite Turn B's newer FollowupsDoc!
    await studio.conversations.send(id, "Turn A commissions");
    await studio.harness.waitForIdle(BG);
    const snapA = await answerAside(studio, id, "Progress Turn A");
    const enteredTurnA = Promise.withResolvers<void>();
    const releaseTurnA = Promise.withResolvers<void>();
    let pausedTurnA = false;
    studio.models.completeSimple = async (model, ctx, opts) => {
      const r = await origComplete(model, ctx, opts);
      if (!pausedTurnA && ctx.systemPrompt?.includes(FOLLOWUPS_PROMPT)) {
        pausedTurnA = true;
        enteredTurnA.resolve();
        await releaseTurnA.promise;
      }
      return r;
    };
    try {
      const slowTurnA = suggestFollowups(studio, id, snapA.snapshot.through_entry);
      await enteredTurnA.promise;
      // User sends Turn B and generates fresh Turn B follow-ups
      await studio.conversations.send(id, "Turn B slippage");
      await studio.harness.waitForIdle(BG);
      const snapB = await answerAside(studio, id, "Progress Turn B");
      const freshTurnB = await suggestFollowups(studio, id, snapB.snapshot.through_entry);
      assert.equal((await currentFollowups(studio, id))?.through_entry, snapB.snapshot.through_entry);
      // Now release slow Turn A: it MUST reject with "The conversation changed" AND leave Turn B's FollowupsDoc intact!
      releaseTurnA.resolve();
      await assert.rejects(() => slowTurnA, /The conversation changed/i);
      const afterCrossRoot = await currentFollowups(studio, id);
      assert.equal(afterCrossRoot?.through_entry, snapB.snapshot.through_entry, "slow Turn A must never regress FollowupsDoc back to Turn A");
      assert.deepEqual(afterCrossRoot?.questions, freshTurnB.questions);
    } finally {
      studio.models.completeSimple = origComplete;
    }

    // 5. CX-RA-09 privacy boundary: live_state.plans.review_blocker exposes public state/reviewer/reason for clean plans
    //    (without internal requestId) and strips reviewer/reason when the plan is tainted by a withdrawn memory!
    const secret5 = "ZENITH_4409_TAINTED_PLAN_SECRET";
    const saved5 = await studio.engine.saveMemory({
      scope: "project",
      owner: pr.id,
      kind: "fact",
      text: secret5,
      applies: "backtest",
      source: { conversation: "seed" },
    });
    await studio.conversations.send(id, "Acknowledge fifth");
    await studio.harness.waitForIdle(BG);
    const taintedRoot = (await studio.harness.snapshot(TurnDoc, conv.id, BG))!.root;
    await studio.harness.commit(async (tx) => {
      const pdoc = await tx.doc(PlanDoc, conv.id);
      pdoc.plans.p1 = {
        id: "p1",
        root: taintedRoot,
        goal: "Plan touching ZENITH_4409_TAINTED_PLAN_SECRET",
        revision: 1,
        state: "active",
        steps: [{ id: "s1", title: "Step 1", dependsOn: [], status: "pending", revision: 1 }],
        mandatoryReview: {
          required: true,
          requestId: "mrev-internal-secret-token-99",
          round: 1,
          reviewer: "risk-committee",
          state: "rejected",
          revision: 1,
          reason: "Missing ZENITH_4409_TAINTED_PLAN_SECRET fee evidence",
          at: Date.now(),
        },
      };
      pdoc.order = ["p1"];
      pdoc.next = 2;
    }, BG);
    // Clean before withdrawal: reviewer & reason visible, internal requestId NEVER exposed
    await answerAside(studio, id, "Why is plan p1 blocked?");
    assert.ok(asideSawPayload.includes("risk-committee"), "clean plan review_blocker must surface reviewer");
    assert.ok(asideSawPayload.includes("fee evidence"), "clean plan review_blocker must surface reason");
    assert.ok(!asideSawPayload.includes("mrev-internal-secret-token-99"), "internal requestId must NEVER leak to aside model");
    // After withdrawal: plan is tainted -> reviewer & reason stripped while structural state/actionable_by remain
    await studio.engine.forgetMemory(String(saved5.id), [["project", pr.id]]);
    await answerAside(studio, id, "What is plan p1 status now?");
    assert.ok(!asideSawPayload.includes("ZENITH_4409_TAINTED_PLAN_SECRET"), "tainted plan review_blocker must not leak withdrawn memory");
    assert.ok(!asideSawPayload.includes("fee evidence"), "tainted plan review_blocker must strip free-text reason");
    assert.ok(!asideSawPayload.includes("mrev-internal-secret-token-99"), "internal requestId must NEVER leak after withdrawal");
    assert.ok(asideSawPayload.includes("\"state\":\"rejected\""), "structural review_blocker state stays intact");
  } finally {
    await studio.close();
  }
});
