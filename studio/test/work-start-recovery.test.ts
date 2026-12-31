// Real native ToolTask intent + real Engine admission, followed by SIGKILL; never graceful close at the crash boundary.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { EngineProcess } from "../src/engine/process.ts";
import { BindingDoc, conversationId } from "../src/agent/documents.ts";
import { WorkDoc, type StartRequest } from "../src/agent/work.ts";
import { PROJECT, PROFILE, PYTHON } from "./support.ts";
import { type CrashConfig, openRecoveryStudio } from "./fixtures/work-start-crash.ts";

async function until(check: () => boolean | Promise<boolean>, description: string) {
  const end = Date.now() + 30_000;
  while (!await check()) { assert.ok(Date.now() < end, description); await delay(20); }
}

function query(root: string, sql: string, ...args: (string | number)[]) {
  const db = new DatabaseSync(root, { readOnly: true });
  try { return db.prepare(sql).all(...args) as Record<string, unknown>[]; }
  finally { db.close(); }
}

for (const mode of ["agent", "round", "committed", "ui"] as const) test(`Study admission hardcrash: ${mode === "ui" ? "UI needs the original requestId retry" : `${mode} native call automatically resumes`}`, { timeout: 150_000 }, async () => {
  const evidence = process.env.RAQS_WORKRESTORE_EVIDENCE ?? tmpdir();
  const root = await mkdtemp(join(evidence, `workrestore15-${mode}-`));
  const engine = new EngineProcess({ python: PYTHON, projectDir: PROJECT, root, profile: PROFILE });
  await engine.start();
  const configPath = join(root, "child.json");
  writeFileSync(configPath, JSON.stringify({ root, socket: engine.client.socketPath, mode } satisfies CrashConfig));
  const child = spawn(process.execPath, [join(import.meta.dirname, "fixtures/work-start-crash.ts"), configPath], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", chunk => { output += String(chunk); });
  child.stderr.on("data", chunk => { output += String(chunk); });
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => child.once("exit", (code, signal) => resolve({ code, signal })));
  const killOwned = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    assert.ok(child.pid);
    const command = execFileSync("ps", ["-p", String(child.pid), "-o", "args="], { encoding: "utf8" });
    assert.ok(command.includes(configPath) && command.includes("fixtures/work-start-crash.ts"), command);
    writeFileSync(join(root, "kill-proof.json"), JSON.stringify({ pid: child.pid, root, command, signal: "SIGKILL" }, null, 2));
    assert.equal(child.kill("SIGKILL"), true);
    assert.equal((await exit).signal, "SIGKILL");
  };
  let studio: Awaited<ReturnType<typeof openRecoveryStudio>> | undefined;
  try {
    await until(() => { assert.equal(child.exitCode, null, output); return existsSync(join(root, "admitted.json")); }, `child did not reach real admission: ${root}`);
    const marker = JSON.parse(readFileSync(join(root, "admitted.json"), "utf8")) as { pid: number; root: string; study: string; parent: string; conversation?: string; binding?: unknown };
    assert.equal(marker.pid, child.pid); assert.equal(marker.root, root);
    assert.equal((await engine.client.study(marker.study)).state, "running");
    const native = join(root, "studio/agent.sqlite"), numerical = join(root, "research.sqlite");
    const before = query(native, "SELECT json_extract(kind,'$') AS kind,record FROM tasks");
    assert.equal(before.filter(task => task.kind === "raqs.work-anchor" || task.kind === "raqs.work-supervisor").length, mode === "committed" ? 2 : 0);
    if (mode === "committed") assert.equal(query(numerical, "SELECT key FROM work_facts WHERE kind='dispatched'").length, 1);
    const calls = before.filter(task => task.kind === "pi.tool").map(task => JSON.parse(String(task.record)) as { input: { callId: string }; state: { checkpoint: { phase: string; replay?: string } } });
    if (mode !== "ui") assert.ok(calls.some(task => task.state.checkpoint.phase === "execute"));
    writeFileSync(join(root, "before-kill.json"), JSON.stringify({ marker, tasks: before, calls }, null, 2));
    await killOwned();
    const config = JSON.parse(readFileSync(configPath, "utf8")) as CrashConfig;
    studio = await openRecoveryStudio(config); // Default resume, no repair of old checkpoints or source state.
    const parent = await studio.conversations.conversation(marker.parent);
    const readWork = () => studio!.harness.snapshot(WorkDoc, parent.id, BG);
    if (mode === "ui") {
      await studio.harness.waitForIdle(BG);
      assert.equal(Object.keys((await readWork())?.units ?? {}).length, 0, "HTTP did not leave a durable start intent");
      const request: StartRequest = { title: "Recovery boundary", mode: "research", objective: "Inspect admitted data without numerical measurements.", study_request: config.request! };
      const first = await studio.extensions.work.start(studio.harness, parent, "same-reviewed-draft", request, BG);
      const again = await studio.extensions.work.start(studio.harness, parent, "same-reviewed-draft", request, BG);
      assert.deepEqual(again, first); assert.equal(first.studyId, marker.study);
    }
    await studio.harness.waitForIdle(BG);
    const work = await readWork();
    assert.equal(Object.keys(work?.units ?? {}).length, 1, "the original native call must recover exactly one Work");
    const unit = Object.values(work!.units)[0]!;
    assert.equal(unit.studyId, marker.study);
    await until(async () => (await readWork())?.units.u1?.status === "done", "the recovered study must finish its actual admitted read");
    assert.equal((await engine.client.study(marker.study)).state, "completed");
    await until(async () => (await parent.context(BG)).messages.some(message => message.role === "user" && JSON.stringify(message.content).includes("[Work unit u1")), "the recovered unit must publish its result to its original parent");
    const binding = await studio.harness.snapshot(BindingDoc, conversationId(unit.conversation)!, BG);
    assert.equal(binding?.studyId, marker.study); assert.equal(binding?.kind, "study");
    const initialBinding = JSON.stringify(binding);
    if (mode === "committed") {
      assert.equal(unit.conversation, marker.conversation);
      assert.deepEqual(binding, marker.binding);
      assert.equal(unit.anchor, (JSON.parse(String(before.find(task => task.kind === "raqs.work-anchor")!.record)) as { id: number }).id);
    }
    if (mode !== "ui") {
      const messages = (await parent.context(BG)).messages;
      const result = messages.find(message => message.role === "toolResult" && message.toolName === "work_start");
      assert.ok(result && result.role === "toolResult" && !result.isError, "the original native call settles successfully after replay");
    }
    await studio.extensions.facts.flush();
    const after = query(native, "SELECT json_extract(kind,'$') AS kind,record FROM tasks");
    assert.equal(after.filter(task => task.kind === "raqs.work-anchor").length, 1);
    assert.equal(after.filter(task => task.kind === "raqs.work-supervisor").length, 1);
    assert.equal(query(numerical, "SELECT id FROM tasks").length, 1);
    assert.equal(query(numerical, "SELECT seq FROM events WHERE task_id=? AND kind='admitted'", marker.study).length, 1);
    assert.equal(query(numerical, "SELECT seq FROM events WHERE task_id=? AND kind='work_started'", marker.study).length, 1, "the running Study is not begun twice");
    assert.equal(query(numerical, "SELECT key FROM work_facts WHERE kind='dispatched'").length, 1, "replayed facts keep the engine's existing identity");
    assert.equal(JSON.stringify(await studio.harness.snapshot(BindingDoc, conversationId(unit.conversation)!, BG)), initialBinding);
    assert.equal(Object.keys((await readWork())!.units).length, 1);
    assert.equal((await readWork())!.units.u1!.anchor, unit.anchor);
    if (config.round) assert.equal((await engine.client.improvementStatus(config.line!)).campaign?.rounds[0]?.study_id, marker.study);
    writeFileSync(join(root, "acceptance.json"), JSON.stringify({ mode, root, study: await engine.client.study(marker.study), work: await readWork(), binding, before, after, recoveredAutomatically: mode !== "ui", sameRequestIdRetry: mode === "ui" }, null, 2));
  } finally {
    await killOwned();
    writeFileSync(join(root, "child.log"), output);
    await studio?.close();
    await engine.stop(); // Keep the owned root, databases, logs and failed evidence.
  }
});
