#!/usr/bin/env node
// Runs Studio node:test suite backed by warm Python fork-zygotes (engine_zygote + qlib_zygote),
// trust-bound dynamic Heavy-First scheduling (v1.2 §1.4), and a frozen pre-seeded read-only SQLite
// engine template (v1.2 §2.3: wal_checkpoint(TRUNCATE) -> journal_mode=DELETE -> exit confirmed ->
// fail-closed whitelist -> inode zero-overlap).
// Every test still spawns its own isolated OS Python engine process, SQLite DB, and private Unix socket.

import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { arch, cpus, platform, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const studioDir = resolve(import.meta.dirname, "..");
const projectDir = resolve(studioDir, "..");
const python = process.env.RAQS_TEST_PYTHON ?? join(projectDir, ".venv", "bin", "python");
const rawArgs = process.argv.slice(2);
let cliConcurrency;
let cliShard;
const userArgs = [];
for (let i = 0; i < rawArgs.length; i++) {
  const arg = rawArgs[i];
  if (arg === "--concurrency" && rawArgs[i + 1]) {
    cliConcurrency = rawArgs[++i];
  } else if (arg.startsWith("--concurrency=")) {
    cliConcurrency = arg.slice("--concurrency=".length);
  } else if (arg === "--shard" && rawArgs[i + 1]) {
    cliShard = rawArgs[++i];
  } else if (arg.startsWith("--shard=")) {
    cliShard = arg.slice("--shard=".length);
  } else {
    userArgs.push(arg);
  }
}
const defaultConcurrency = String(Math.min(8, Math.max(2, cpus().length)));
const concurrency = cliConcurrency ?? process.env.RAQS_TEST_CONCURRENCY ?? defaultConcurrency;

// Measured Top heavy-tail Studio test files (including all 12 previously missing slow files from v1.2 §2.1).
// Serves as deterministic fail-closed fallback when no trust-validated timings-manifest.v2.json is present.
const HEAVY_FIRST = [
  "memory-backfill.test.ts",
  "team.test.ts",
  "lifecycle.test.ts",
  "improvement-chain.test.ts",
  "rsi-v53.test.ts",
  "review.test.ts",
  "curator.test.ts",
  "member-chain.test.ts",
  "forge-revisions.test.ts",
  "work.test.ts",
  "layer-fit.test.ts",
  "outputs.test.ts",
  "coverage.test.ts",
  "unit-timeout-study.test.ts",
  "tiers.test.ts",
  "write-recovery.test.ts",
  "work-start-recovery.test.ts",
  "mcp-oauth.test.ts",
  "plan-input-binding.test.ts",
  "context-overflow.test.ts",
  "learning-cases.test.ts",
  "learning.test.ts",
  "memory-harness.test.ts",
  "c4b-audit-closure.test.ts",
  "plan-work-e2e.test.ts",
  "web.test.ts",
  "web-announcement.test.ts",
  "wave3-rev7-closure.test.ts",
  "wave3-rev8-closure.test.ts",
  "wave3-lh-rq-e2e.test.ts",
  "engine-outage.test.ts",
];

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const canonicalJson = (obj) => {
  if (Array.isArray(obj)) return `[${obj.map(canonicalJson).join(",")}]`;
  if (obj && typeof obj === "object") {
    const keys = Object.keys(obj).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
  }
  return JSON.stringify(obj);
};

export function computeStudioTrust(collectionIds) {
  let gitHead = "unknown";
  let diffSha = sha256(Buffer.alloc(0));
  try {
    gitHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: projectDir, encoding: "utf8" }).trim();
    diffSha = sha256(execFileSync("git", ["diff", "HEAD"], { cwd: projectDir }));
  } catch {
    // ignore outside git
  }
  const hashFiles = (rels) => {
    const map = {};
    for (const rel of rels) {
      const p = join(projectDir, rel);
      if (existsSync(p)) map[rel] = sha256(readFileSync(p));
    }
    return sha256(canonicalJson(map));
  };
  const lockfileSha = hashFiles(["studio/package-lock.json", "studio/package.json", "pyproject.toml"]);
  const configSha = hashFiles(["studio/tsconfig.json", "studio/web/tsconfig.json", "studio/scripts/run-tests-warm.mjs"]);
  const collectionSha = sha256(canonicalJson([...collectionIds].sort()));
  return {
    candidate_fp: sha256(canonicalJson({ git_head: gitHead, diff_sha256: diffSha, suite_id: "raqs.studio-full" })),
    git_head: gitHead,
    diff_sha256: diffSha,
    lockfile_sha256: lockfileSha,
    config_sha256: configSha,
    collection_ids_sha256: collectionSha,
    host_profile: { os: platform(), arch: arch(), cpu_count: cpus().length, runtime_ver: `node${process.versions.node.split(".")[0]}` },
  };
}

/** Validate `timings-manifest.current.json` against all 6 v1.2 §1.4 trust rules (parity with Python `_speedup_support.py`):
 *  1) schema_version & suite_id; 2) candidate_fp / git_head / diff_sha256 / lockfile_sha256 / config_sha256;
 *  3) host_profile (os/arch/runtime_ver) & recorded_at TTL / clock-skew [-300s, 7d];
 *  4) version_seq >= 1 & monotonic non-rollback vs `.timings.hwm.json`;
 *  5) exact collection_ids_sha256 & zero duplicate/ghost IDs; 6) fail-closed fallback to HEAVY_FIRST. */
export function resolveDynamicOrderWithReason(
  allFiles,
  {
    manifestDir = process.env.RAQS_TIMINGS_MANIFEST_DIR?.trim() ?? "",
    expectedTrust = null,
    nowMs = Date.now(),
    maxTtlSeconds = 7 * 86400,
  } = {},
) {
  const fallbackOrder = () => {
    const heavyRank = (name) => {
      const idx = HEAVY_FIRST.indexOf(name);
      return idx === -1 ? 1000 : idx;
    };
    return [...allFiles].sort((a, b) => heavyRank(a) - heavyRank(b) || a.localeCompare(b));
  };
  const fail = (reason) => ({ files: fallbackOrder(), fallbackReason: reason });

  if (!manifestDir) return fail("MANIFEST_MISSING");
  const currentPath = join(manifestDir, "timings-manifest.current.json");
  const hwmPath = join(manifestDir, ".timings.hwm.json");
  if (!existsSync(currentPath)) return fail("MANIFEST_MISSING");
  try {
    const data = JSON.parse(readFileSync(currentPath, "utf8"));
    if (data?.schema_version !== "2.0" || data?.suite_id !== "raqs.studio-full" || !Array.isArray(data.items)) {
      return fail("MANIFEST_CORRUPT");
    }
    const trust = expectedTrust ?? computeStudioTrust(allFiles);
    if (
      data.candidate_fp !== trust.candidate_fp ||
      data.git_head !== trust.git_head ||
      data.diff_sha256 !== trust.diff_sha256
    ) {
      return fail("CANDIDATE_FP_MISMATCH");
    }
    if (data.lockfile_sha256 !== trust.lockfile_sha256 || data.config_sha256 !== trust.config_sha256) {
      return fail("LOCKFILE_OR_CONFIG_DRIFT");
    }
    // Check 3a: host_profile compatibility (os / arch / runtime_ver)
    const expHp = trust.host_profile ?? {};
    const gotHp = data.host_profile ?? {};
    if (gotHp.os !== expHp.os || gotHp.arch !== expHp.arch || gotHp.runtime_ver !== expHp.runtime_ver) {
      return fail("LOCKFILE_OR_CONFIG_DRIFT");
    }
    // Check 3b: recorded_at valid ISO timestamp & TTL / clock-skew [-300s, maxTtlSeconds]
    if (typeof data.recorded_at !== "string") return fail("MANIFEST_CORRUPT");
    const recMs = Date.parse(data.recorded_at);
    if (!Number.isFinite(recMs)) return fail("MANIFEST_CORRUPT");
    const ageSeconds = (nowMs - recMs) / 1000;
    if (ageSeconds < -300 || ageSeconds > maxTtlSeconds) {
      return fail("LOCKFILE_OR_CONFIG_DRIFT");
    }
    // Check 4: monotonic version_seq >= 1 & non-rollback vs `.timings.hwm.json`
    const verSeq = Number(data.version_seq);
    if (!Number.isInteger(verSeq) || verSeq < 1) {
      return fail("NON_MONOTONIC_VERSION");
    }
    if (existsSync(hwmPath)) {
      let hwmSeq;
      try {
        hwmSeq = Number(JSON.parse(readFileSync(hwmPath, "utf8")).version_seq ?? 0);
      } catch {
        return fail("MANIFEST_CORRUPT");
      }
      if (!Number.isInteger(hwmSeq) || verSeq < hwmSeq) {
        return fail("NON_MONOTONIC_VERSION");
      }
    }
    // Check 5: collection integrity (no duplicates, no ghost IDs, exact collection_ids_sha256)
    const durById = new Map();
    for (const it of data.items) {
      if (!it || typeof it.id !== "string" || durById.has(it.id)) return fail("COLLECTION_INCOMPATIBLE");
      durById.set(it.id, Number(it.duration_s) || 0);
    }
    if (
      data.collection_ids_sha256 !== trust.collection_ids_sha256 ||
      durById.size !== allFiles.length ||
      allFiles.some((f) => !durById.has(f))
    ) {
      return fail("COLLECTION_INCOMPATIBLE");
    }
    return {
      files: [...allFiles].sort((a, b) => (durById.get(b) ?? 0) - (durById.get(a) ?? 0) || a.localeCompare(b)),
      fallbackReason: null,
    };
  } catch {
    return fail("MANIFEST_CORRUPT");
  }
}

export function resolveDynamicOrder(allFiles) {
  return resolveDynamicOrderWithReason(allFiles).files;
}

const SINGLE_THREAD_BLAS_ENV = {
  VECLIB_MAXIMUM_THREADS: process.env.VECLIB_MAXIMUM_THREADS ?? "1",
  OPENBLAS_NUM_THREADS: process.env.OPENBLAS_NUM_THREADS ?? "1",
  OMP_NUM_THREADS: process.env.OMP_NUM_THREADS ?? "1",
  MKL_NUM_THREADS: process.env.MKL_NUM_THREADS ?? "1",
  NUMEXPR_NUM_THREADS: process.env.NUMEXPR_NUM_THREADS ?? "1",
  RAQS_COMPUTE_WORKERS: process.env.RAQS_COMPUTE_WORKERS ?? "1",
};

function spawnZygote(moduleName, sockPath) {
  const proc = spawn(python, ["-B", "-m", moduleName, sockPath], {
    cwd: projectDir,
    env: {
      ...process.env,
      ...SINGLE_THREAD_BLAS_ENV,
      PYTHONDONTWRITEBYTECODE: "1",
      RAQS_ZYGOTE_PARENT_PID: String(process.pid),
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const ready = new Promise((resolveReady, rejectReady) => {
    let out = "";
    const timer = setTimeout(() => rejectReady(new Error(`${moduleName} did not report READY in 30s`)), 30_000);
    proc.stdout.on("data", (chunk) => {
      out += chunk.toString("utf8");
      if (out.includes("READY\n")) {
        clearTimeout(timer);
        resolveReady();
      }
    });
    proc.once("exit", (code, signal) => {
      clearTimeout(timer);
      rejectReady(new Error(`${moduleName} exited before READY (code=${code}, signal=${signal})`));
    });
  });
  return { proc, ready };
}

async function stopChild(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  const closed = new Promise((r) => proc.once("exit", r));
  proc.kill("SIGTERM");
  await Promise.race([closed, new Promise((r) => setTimeout(r, 3000))]);
  if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
}

function freezeTemplateDir(templateDir) {
  // v1.2 §2.3: PRAGMA wal_checkpoint(TRUNCATE) -> journal_mode=DELETE -> close -> verify 0 forbidden files -> chmod 0o444.
  execFileSync(
    python,
    [
      "-B",
      "-c",
      `import sqlite3, sys
from pathlib import Path
root = Path(sys.argv[1]).resolve()
for db in sorted(root.rglob("*.sqlite")):
    conn = sqlite3.connect(str(db))
    has_meta = conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='store_meta'").fetchone()
    if has_meta:
        conn.execute("DELETE FROM store_meta WHERE key = 'instance_id'")
        conn.commit()
    conn.execute("PRAGMA wal_checkpoint(TRUNCATE);")
    conn.execute("PRAGMA journal_mode=DELETE;")
    conn.commit()
    conn.close()
forbidden = (".wal", "-wal", ".shm", "-shm", ".sock", ".pid", ".lock", ".tmp")
bad = [str(p.relative_to(root)) for p in root.rglob("*") if p.is_symlink() or p.name.lower().endswith(forbidden)]
if bad:
    raise SystemExit(f"Forbidden template files remain: {bad}")
`,
      templateDir,
    ],
    { cwd: projectDir, env: { ...process.env, ...SINGLE_THREAD_BLAS_ENV, PYTHONDONTWRITEBYTECODE: "1" }, stdio: "inherit" },
  );
  // Make template files read-only (0o444) so no test can ever mutate the frozen template.
  const markReadOnly = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) markReadOnly(full);
      else if (entry.isFile() && !lstatSync(full).isSymbolicLink()) chmodSync(full, 0o444);
    }
  };
  markReadOnly(templateDir);
}

async function buildPreseededEngineTemplate(templateDir, engineSockPath) {
  // Boot one isolated seed Studio against `templateDir` so schema + all built-in assets/playbooks are persisted,
  // then close Studio + Engine completely (confirming process exit) and delete the ephemeral `seed-studio` subdir.
  const seedScript = `
import { rmSync } from "node:fs";
import { join } from "node:path";
import { EngineProcess } from "./src/engine/process.ts";
import { Studio } from "./src/studio.ts";
import { PROFILE, PROJECT, PYTHON, QUIET_SWITCHES, scriptedModels } from "./test/support.ts";

const root = process.argv[1];
const engine = new EngineProcess({ python: PYTHON, projectDir: PROJECT, root, profile: PROFILE });
await engine.start();
const studioRoot = join(root, "__seed_studio__");
const studio = await Studio.open({
  switches: { ...QUIET_SWITCHES },
  projectDir: PROJECT,
  root: studioRoot,
  python: PYTHON,
  profile: PROFILE,
  credentials: join(root, "__seed_credentials__.json"),
  model: { provider: "faux", modelId: "faux-1", thinking: "off" },
  models: scriptedModels(() => { throw new Error("unexpected seed model call"); }),
  engine: engine.client,
});
await studio.close();
await engine.stop();
rmSync(studioRoot, { recursive: true, force: true });
rmSync(join(root, "__seed_credentials__.json"), { force: true });
`;
  await new Promise((resolveSeed, rejectSeed) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", seedScript, templateDir], {
      cwd: studioDir,
      env: {
        ...process.env,
        ...SINGLE_THREAD_BLAS_ENV,
        PYTHONDONTWRITEBYTECODE: "1",
        RAQS_ENGINE_ZYGOTE_SOCK: engineSockPath,
        RAQS_ENGINE_TEMPLATE_DIR: "",
      },
      stdio: "inherit",
    });
    child.once("exit", (code, sig) => {
      if (code === 0) resolveSeed();
      else rejectSeed(new Error(`Engine template seeding failed (code=${code}, signal=${sig})`));
    });
  });
  freezeTemplateDir(templateDir);
}

async function runCli() {
  const discovered = readdirSync(join(studioDir, "test")).filter((name) => name.endsWith(".test.ts"));
  let orderedFiles = userArgs.length ? userArgs : resolveDynamicOrder(discovered).map((name) => join("test", name));
  const shardSpec = cliShard ?? process.env.RAQS_TEST_SHARD;
  if (shardSpec && !userArgs.length) {
    const [idxRaw, totalRaw] = shardSpec.split("/");
    const idx = Number(idxRaw);
    const total = Number(totalRaw);
    if (Number.isInteger(idx) && Number.isInteger(total) && total > 0 && idx >= 0 && idx < total) {
      orderedFiles = orderedFiles.filter((_, i) => i % total === idx);
    }
  }
  const testFiles = orderedFiles;
  const sockDir = mkdtempSync(join(tmpdir(), "raqs-zygote-"));
  chmodSync(sockDir, 0o700);
  const engineSockPath = join(sockDir, "engine-zygote.sock");
  const qlibSockPath = join(sockDir, "qlib-zygote.sock");
  const templateDir = join(sockDir, "engine-template");

  const engineZygote = spawnZygote("raqs.engine_zygote", engineSockPath);
  const qlibZygote = spawnZygote("raqs.qlib_zygote", qlibSockPath);

  let exitCode = 1;
  try {
    await Promise.all([engineZygote.ready, qlibZygote.ready]);
    let resolvedTemplateDir = "";
    if (process.env.RAQS_DISABLE_ENGINE_TEMPLATE !== "1") {
      await buildPreseededEngineTemplate(templateDir, engineSockPath);
      resolvedTemplateDir = templateDir;
    }
    exitCode = await new Promise((resolveRun) => {
      const runner = spawn(
        process.execPath,
        ["--test", `--test-concurrency=${concurrency}`, ...testFiles],
        {
          cwd: studioDir,
          env: {
            ...process.env,
            ...SINGLE_THREAD_BLAS_ENV,
            PYTHONDONTWRITEBYTECODE: "1",
            RAQS_ENGINE_ZYGOTE_SOCK: engineSockPath,
            RAQS_QLIB_ZYGOTE_SOCK: qlibSockPath,
            ...(resolvedTemplateDir ? { RAQS_ENGINE_TEMPLATE_DIR: resolvedTemplateDir } : {}),
          },
          stdio: "inherit",
        },
      );
      runner.once("exit", (code, signal) => resolveRun(code ?? (signal ? 128 : 1)));
    });
  } finally {
    await Promise.all([stopChild(engineZygote.proc), stopChild(qlibZygote.proc)]);
    // Restore write permission on read-only template files before recursive cleanup.
    if (existsSync(templateDir)) {
      const makeWritable = (dir) => {
        chmodSync(dir, 0o700);
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name);
          if (entry.isDirectory()) makeWritable(full);
          else chmodSync(full, 0o600);
        }
      };
      try {
        makeWritable(templateDir);
      } catch {
        // ignore
      }
    }
    rmSync(sockDir, { recursive: true, force: true });
  }
  process.exit(exitCode);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  await runCli();
}
