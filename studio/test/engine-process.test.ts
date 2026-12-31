import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { EngineProcess } from "../src/engine/process.ts";
import { PROFILE, PROJECT, PYTHON } from "./support.ts";

test("a long workspace starts through private temporary IPC and removes only that IPC on stop", async () => {
  const base = await mkdtemp(join(tmpdir(), "raqs-process-test-"));
  const root = join(base, "research-workspace-with-a-deliberately-long-project-name-and-long-acceptance-directory");
  const engine = new EngineProcess({ python: PYTHON, projectDir: PROJECT, root, profile: PROFILE });
  try {
    assert.ok(Buffer.byteLength(join(root, "run", "engine.sock")) > 104);
    assert.ok(Buffer.byteLength(engine.client.socketPath) < 104);
    assert.equal((await stat(dirname(engine.client.socketPath))).mode & 0o777, 0o700);
    await engine.start();
    assert.equal((await engine.client.health()).ok, true);
    await engine.stop();
    await assert.rejects(stat(dirname(engine.client.socketPath)), { code: "ENOENT" });
    assert.ok((await stat(join(root, "research.sqlite"))).isFile(), "the workspace survives engine shutdown");
  } finally { await engine.stop(); await rm(base, { recursive: true, force: true }); }
});

test("a failed startup releases its private IPC and stops scheduled restarts", async () => {
  const root = await mkdtemp(join(tmpdir(), "raqs-fail-test-"));
  const engine = new EngineProcess({ python: PYTHON, projectDir: PROJECT, root, profile: join(root, "missing-profile.json"), startupSeconds: 3 });
  try {
    await assert.rejects(engine.start(), /Engine exited during startup|Engine did not become ready/);
    await assert.rejects(stat(dirname(engine.client.socketPath)), { code: "ENOENT" });
  } finally { await engine.stop(); await rm(root, { recursive: true, force: true }); }
});
