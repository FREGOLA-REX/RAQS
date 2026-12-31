// Controlled OS-sandboxed executable negative-guard verifiers for Studio learning/RSI.
//
// Authoritative Execution Boundary:
// - Studio agent-plane learning (`Studio.probeVerifiers` -> `Judgments.settle()`) uses `StudioVerifierRegistry`
//   as its single authoritative OS-sandboxed negative-guardrail boundary for `CuratorDoc.probes` playback.
// - Python quant-engine verification (`App.verifiers` / `POST /v1/verifiers/{id}/run`) uses `raqs/verifiers.py`
//   as its single authoritative OS-sandboxed negative-guardrail boundary for quant receipts (accounting, PIT, citations).
// Both boundaries enforce identical OS network-denied default-deny read-only isolation, CPU/memory caps, explicit
// manifest authorization, answer isolation, strict monotone negative-guardrail semantics, and clean process-group teardown.
//
// Hard invariants:
// 1. Explicit manifest contract: id, version, pinned source + sourceSha256, dependencyVersions, strict inputSchema,
//    resourceLimits (cpuSeconds, memoryMb, wallTimeoutMs), and guardrail === "negative_only".
// 2. Explicit authorization gate: scripts execute ONLY when explicitly authorized for their exact manifestSha256.
// 3. OS network-denied default-deny read-only sandbox:
//    - macOS: `/usr/bin/sandbox-exec` with `(version 1)(deny default)` + minimal interpreter/workDir read-only allowlist
//      (blocks network, process-fork, ALL writes including workDir, and external reads such as /Users, /private/var/tmp,
//      /var/log, /Applications, /opt, /etc) + kernel `RLIMIT_CPU` (`ulimit -t`) + Node `--max-old-space-size` / Python RSS guard.
//    - Linux: `bwrap --unshare-all --unshare-net --die-with-parent --new-session --tmpfs / --proc /proc --dev /dev --tmpfs /tmp`
//      with minimal read-only binds and `--remount-ro /` + `RLIMIT_CPU` + `RLIMIT_AS` (Python) / `--max-old-space-size` (Node).
// 4. Answer isolation: recursively rejects payloads containing formal answer keys (`formal_answer`, `holdout_labels`,
//    `sealed_accept`, `ground_truth_solution`, `oracle_answer`).
// 5. Monotone negative-guardrail only & clean diagnostics:
//    - `pass_no_veto`: leaves upstream verdict untouched (NEVER auto-promotes `rejected`/`inconclusive`/`not_proven`).
//    - `veto_reject`: hard-vetoes candidate (`rejected`) even if model judge approved.
//    - `error_blocked`: hard-stop (downgrades `proven`/`accepted` to `inconclusive`; `fallbackToModelApproval: false`).
//    - Never echoes raw host paths, Seatbelt profile strings, or matched withdrawn secret tokens into reviews/UI.

import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const FORBIDDEN_ANSWER_KEYS: ReadonlySet<string> = new Set([
  "formal_answer",
  "holdout_labels",
  "sealed_accept",
  "ground_truth_solution",
  "oracle_answer",
  "expected_formal_answer",
]);

export type VerifierResourceLimits = {
  cpuSeconds: number;
  memoryMb: number;
  wallTimeoutMs: number;
};

export type VerifierInputSchema = {
  type: "object";
  required?: string[];
  additionalProperties?: boolean;
  properties: Record<string, { type: "string" | "number" | "integer" | "boolean" | "object" | "array" }>;
};

export type VerifierManifest = {
  id: string;
  name: string;
  version: string;
  runtime: "node" | "python";
  source: string;
  sourceSha256: string;
  dependencyVersions: Record<string, string>;
  inputSchema: VerifierInputSchema;
  resourceLimits: VerifierResourceLimits;
  guardrail: "negative_only";
};

export type VerifierAuthorization = {
  authorized: boolean;
  manifestSha256: string;
  authorizedBy: string | null;
  authorizedAt: number | null;
};

export type VerifierRunResult = {
  verifierId: string;
  manifestSha256?: string;
  verdict: "pass_no_veto" | "veto_reject" | "error_blocked";
  guardrail: "negative_only";
  fallbackToModelApproval: false;
  sandbox?: string;
  violations: string[];
  errorCode?: string;
  detail?: string;
  details?: Record<string, unknown>;
  elapsedMs: number;
};

export type UpstreamVerdict = "proven" | "not_proven" | "rejected" | "inconclusive" | "accepted";

export type NegativeGuardrailDecision<V extends UpstreamVerdict = UpstreamVerdict> = {
  finalVerdict: V | "rejected" | "inconclusive";
  upstreamVerdict: V;
  guardrailTriggered: boolean;
  triggerKind: "veto_reject" | "error_blocked" | null;
  fallbackToModelApproval: false;
  reasons: string[];
};

const SENSITIVE_PATH_RE = /\/(?:Users|home|private\/var|var\/folders|tmp)\/[^\s'":;,)\]]+/g;

export function sanitizeSandboxDetail(raw: string | undefined, errorCode: string): string {
  if (errorCode === "verifier_timeout" || errorCode === "verifier_cpu_limit") {
    return "Execution exceeded CPU or wall-time limit inside the OS sandbox.";
  }
  if (errorCode === "verifier_memory_limit") {
    return "Execution exceeded memory limit inside the OS sandbox.";
  }
  if (errorCode === "sandbox_unavailable") {
    return "No supported OS network-denied sandbox is available on this host.";
  }
  const cleaned = String(raw ?? "")
    .replace(/Command failed:[^\n]*/g, "Sandbox execution failed.")
    .replace(/\(version 1\)[^\n]*/g, "<sandbox-profile>")
    .replace(SENSITIVE_PATH_RE, "<sandbox-path>")
    .trim();
  return (cleaned || "Sandbox execution failed.").slice(0, 400);
}

export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}

export function computeManifestSha256(manifest: VerifierManifest): string {
  return sha256Text(stableStringify(manifest));
}

export function validateVerifierManifest(raw: unknown): VerifierManifest {
  if (!raw || typeof raw !== "object") throw new Error("verifier_manifest_invalid: manifest must be an object");
  const m = raw as Record<string, unknown>;
  if (m.guardrail !== "negative_only") {
    throw new Error("verifier_guardrail_violation: executable verifiers are strictly restricted to guardrail='negative_only'");
  }
  const id = typeof m.id === "string" ? m.id : "";
  if (!/^verifier-[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) {
    throw new Error(`verifier_manifest_invalid: invalid verifier id '${id}'`);
  }
  const source = typeof m.source === "string" ? m.source : "";
  if (source.length < 10 || source.length > 50_000) {
    throw new Error("verifier_manifest_invalid: source length out of bounds");
  }
  const sourceSha256 = typeof m.sourceSha256 === "string" ? m.sourceSha256 : "";
  const actualSha = sha256Text(source);
  if (actualSha !== sourceSha256) {
    throw new Error(`verifier_manifest_invalid: sourceSha256 mismatch (expected ${sourceSha256}, actual ${actualSha})`);
  }
  const runtime = m.runtime === "node" || m.runtime === "python" ? m.runtime : null;
  if (!runtime) throw new Error("verifier_manifest_invalid: runtime must be 'node' or 'python'");
  const limits = (m.resourceLimits ?? {}) as Partial<VerifierResourceLimits>;
  const cpuSeconds = Number(limits.cpuSeconds);
  const memoryMb = Number(limits.memoryMb);
  const wallTimeoutMs = Number(limits.wallTimeoutMs);
  if (!Number.isInteger(cpuSeconds) || cpuSeconds < 1 || cpuSeconds > 30) {
    throw new Error("verifier_manifest_invalid: cpuSeconds must be an integer in [1, 30]");
  }
  if (!Number.isInteger(memoryMb) || memoryMb < 32 || memoryMb > 512) {
    throw new Error("verifier_manifest_invalid: memoryMb must be an integer in [32, 512]");
  }
  if (!Number.isInteger(wallTimeoutMs) || wallTimeoutMs < 500 || wallTimeoutMs > 35_000) {
    throw new Error("verifier_manifest_invalid: wallTimeoutMs must be an integer in [500, 35000]");
  }
  const schema = m.inputSchema as VerifierInputSchema | undefined;
  if (!schema || schema.type !== "object" || !schema.properties || typeof schema.properties !== "object") {
    throw new Error("verifier_manifest_invalid: inputSchema must declare type='object' and properties");
  }
  return {
    id,
    name: String(m.name ?? id),
    version: String(m.version ?? "1.0.0"),
    runtime,
    source,
    sourceSha256,
    dependencyVersions: (m.dependencyVersions && typeof m.dependencyVersions === "object"
      ? (m.dependencyVersions as Record<string, string>)
      : {}) as Record<string, string>,
    inputSchema: schema,
    resourceLimits: { cpuSeconds, memoryMb, wallTimeoutMs },
    guardrail: "negative_only",
  };
}

function findForbiddenAnswerKey(value: unknown, path = "$"): string | null {
  if (!value || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = findForbiddenAnswerKey(value[i], `${path}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_ANSWER_KEYS.has(k.toLowerCase())) return `${path}.${k}`;
    const hit = findForbiddenAnswerKey(v, `${path}.${k}`);
    if (hit) return hit;
  }
  return null;
}

function validatePayloadSchema(payload: Record<string, unknown>, schema: VerifierInputSchema): string | null {
  for (const req of schema.required ?? []) {
    if (!(req in payload)) return `Missing required input field '${req}'`;
  }
  if (schema.additionalProperties === false) {
    const extra = Object.keys(payload).filter((k) => !(k in schema.properties));
    if (extra.length) return `Unexpected input fields: ${extra.join(", ")}`;
  }
  for (const [k, prop] of Object.entries(schema.properties)) {
    if (!(k in payload)) continue;
    const val = payload[k];
    if (prop.type === "string" && typeof val !== "string") return `Field '${k}' must be a string`;
    if (prop.type === "boolean" && typeof val !== "boolean") return `Field '${k}' must be a boolean`;
    if (prop.type === "number" && (typeof val !== "number" || !Number.isFinite(val))) return `Field '${k}' must be a finite number`;
    if (prop.type === "integer" && (!Number.isInteger(val))) return `Field '${k}' must be an integer`;
    if (prop.type === "array" && !Array.isArray(val)) return `Field '${k}' must be an array`;
    if (prop.type === "object" && (!val || typeof val !== "object" || Array.isArray(val))) return `Field '${k}' must be an object`;
  }
  return null;
}

let cachedPythonRuntime: { bin: string; roots: string[] } | null = null;

function resolvePythonRuntime(): { bin: string; roots: string[] } {
  if (cachedPythonRuntime) return cachedPythonRuntime;
  let pyBin = "python3";
  try {
    pyBin = execFileSync("/usr/bin/which", ["python3"], { encoding: "utf8", timeout: 3000 }).trim() || "python3";
  } catch {
    pyBin = "/usr/bin/python3";
  }
  const roots = new Set<string>();
  try {
    const raw = execFileSync(
      pyBin,
      [
        "-B",
        "-I",
        "-c",
        "import json, os, sys; print(json.dumps([os.path.realpath(p) for p in {sys.executable, sys.prefix, sys.exec_prefix, sys.base_prefix, sys.base_exec_prefix}]))",
      ],
      { encoding: "utf8", timeout: 3000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } },
    ).trim();
    const paths = JSON.parse(raw) as string[];
    for (const p of paths) {
      if (p && existsSync(p)) {
        const stat = lstatSync(p);
        roots.add(stat.isDirectory() ? p : resolve(p, "..", ".."));
      }
    }
  } catch {
    try {
      roots.add(realpathSync(resolve(pyBin, "..", "..")));
    } catch {
      // fallback to /usr already in allowlist
    }
  }
  cachedPythonRuntime = { bin: realpathSync(pyBin), roots: [...roots].sort() };
  return cachedPythonRuntime;
}

const PYTHON_LAUNCHER = [
  "import resource, runpy, sys",
  "cpu = int(sys.argv[1])",
  "mem = int(sys.argv[2])",
  "_soft_cur, _hard_cur = resource.getrlimit(resource.RLIMIT_CPU)",
  "_new_hard = cpu + 1 if _hard_cur == resource.RLIM_INFINITY else min(cpu + 1, _hard_cur)",
  "_new_soft = min(cpu, _new_hard)",
  "resource.setrlimit(resource.RLIMIT_CPU, (_new_soft, _new_hard))",
  "if sys.platform.startswith('linux') and mem > 0:",
  "    try:",
  "        resource.setrlimit(resource.RLIMIT_AS, (mem, mem))",
  "    except (ValueError, OSError):",
  "        pass",
  "script = sys.argv[3]",
  "sys.argv = [script, *sys.argv[4:]]",
  "runpy.run_path(script, run_name='__main__')",
].join("\n");

/** Strict default-deny read-only macOS Seatbelt profile:
 *  - `(deny default)` denies network, process-fork, ALL file writes (even inside workDir), and ALL external reads
 *    (`/Users`, `/private/var/tmp`, `/var/log`, `/Applications`, `/opt`, `/etc`, `/Library/Preferences`).
 *  - Read access is allowlisted strictly to `workDir`, the specific interpreter root(s), `/System`, `/usr/lib`,
 *    `/usr/share`, `/private/var/db`, and `/dev/{null,urandom,random,dtracehelper}`. */
function seatbeltProfile(workDir: string, runtimeRoots: readonly string[]): string {
  const esc = (p: string) => p.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const resolvedWork = realpathSync(workDir);
  const allowedSubpaths = [
    ...new Set([
      resolvedWork,
      ...runtimeRoots,
      "/System",
      "/usr/lib",
      "/usr/share",
      "/private/var/db",
    ]),
  ]
    .sort()
    .map((p) => `(subpath "${esc(p)}")`)
    .join(" ");
  return [
    "(version 1)",
    "(deny default)",
    "(allow process-exec*)",
    "(allow sysctl-read)",
    "(allow mach-lookup)",
    "(allow file-read-metadata)",
    "(allow file-map-executable)",
    "(allow process-info* (target self))",
    `(allow file-read* ${allowedSubpaths} (literal "/") (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random") (literal "/dev/dtracehelper"))`,
    '(allow file-read-data (literal "/usr/bin/sandbox-exec"))',
  ].join("");
}

/** Hardened Linux bubblewrap arguments aligned with `raqs/sandbox.py` (read-only workDir, fresh empty root,
 *  private /proc /dev /tmp, network/pid/ipc/user namespace isolation, `--new-session`, `--remount-ro /`). */
function linuxBwrapArgs(workDir: string, runtimeRoots: readonly string[]): string[] {
  const realWork = realpathSync(workDir);
  const args: string[] = [
    "--unshare-all",
    "--unshare-net",
    "--die-with-parent",
    "--new-session",
    "--tmpfs",
    "/",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--ro-bind",
    "/usr",
    "/usr",
  ];
  for (const name of ["bin", "sbin", "lib", "lib32", "lib64"]) {
    const top = `/${name}`;
    if (!existsSync(top)) continue;
    const st = lstatSync(top);
    if (st.isSymbolicLink()) {
      args.push("--symlink", readlinkSync(top), top);
    } else if (st.isDirectory()) {
      args.push("--ro-bind", top, top);
    }
  }
  for (const root of [...new Set(runtimeRoots)].sort()) {
    if (!root.startsWith("/usr/") && root !== "/usr" && existsSync(root)) {
      args.push("--ro-bind", root, root);
    }
  }
  args.push("--ro-bind", realWork, realWork);
  if (workDir !== realWork) {
    args.push("--ro-bind", realWork, workDir);
  }
  args.push("--chdir", realWork, "--remount-ro", "/", "--remount-ro", "/tmp");
  return args;
}

function runSandboxedProcess(
  cmd: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    wallTimeoutMs: number;
    memoryMb: number;
    monitorMacPythonRss: boolean;
  },
): Promise<{
  ok: boolean;
  stdout: string;
  stderr: string;
  errorCode?: string;
}> {
  return new Promise((resolvePromise) => {
    // Spawn in a detached process group so CPU-limit or wall-timeout teardown kills the ENTIRE process group
    // (zero orphan subprocesses left behind, ARCH-RAQS-C2-SBOX-02).
    const child = spawn(cmd, args, {
      cwd: options.cwd,
      env: { ...options.env, PYTHONDONTWRITEBYTECODE: "1" },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const maxBytes = 512 * 1024;
    let stdout = "";
    let stderr = "";
    let finished = false;
    let forcedError: string | undefined;

    const killGroup = () => {
      if (child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
          return;
        } catch {
          // process group may already be gone; fall back to direct child kill
        }
      }
      try {
        child.kill("SIGKILL");
      } catch {
        // already exited
      }
    };

    const killChild = (reason: string) => {
      if (!forcedError) forcedError = reason;
      killGroup();
    };

    const wallTimer = setTimeout(() => killChild("verifier_timeout"), options.wallTimeoutMs);

    let rssTimer: ReturnType<typeof setInterval> | undefined;
    if (options.monitorMacPythonRss && child.pid) {
      const pidStr = String(child.pid);
      const maxKb = options.memoryMb * 1024;
      rssTimer = setInterval(() => {
        if (finished) return;
        try {
          const out = execFileSync("/bin/ps", ["-o", "rss=", "-p", pidStr], { encoding: "utf8", timeout: 500 }).trim();
          const rssKb = Number(out);
          if (Number.isFinite(rssKb) && rssKb > maxKb) {
            killChild("verifier_memory_limit");
          }
        } catch {
          // process exited
        }
      }, 40);
    }

    const cleanup = () => {
      clearTimeout(wallTimer);
      if (rssTimer) clearInterval(rssTimer);
      killGroup();
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length + chunk.length > maxBytes) {
        killChild("verifier_output_limit");
        return;
      }
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 4096) stderr += chunk.slice(0, 4096 - stderr.length);
    });

    child.on("error", (err) => {
      if (finished) return;
      finished = true;
      cleanup();
      resolvePromise({ ok: false, stdout, stderr: err.message, errorCode: "verifier_sandbox_failed" });
    });

    child.on("close", (code, signal) => {
      if (finished) return;
      finished = true;
      cleanup();
      if (forcedError) {
        resolvePromise({ ok: false, stdout, stderr, errorCode: forcedError });
        return;
      }
      if (signal === "SIGXCPU" || code === 152) {
        resolvePromise({ ok: false, stdout, stderr, errorCode: "verifier_cpu_limit" });
        return;
      }
      if (signal === "SIGKILL" || signal === "SIGTERM") {
        resolvePromise({ ok: false, stdout, stderr, errorCode: "verifier_timeout" });
        return;
      }
      if (code !== 0) {
        resolvePromise({ ok: false, stdout, stderr, errorCode: "verifier_sandbox_failed" });
        return;
      }
      resolvePromise({ ok: true, stdout, stderr });
    });
  });
}

export const DARWIN_SANDBOX_SH = 'cpu="$1"; prof="$2"; shift 2; ulimit -t "$cpu"; exec /usr/bin/sandbox-exec -p "$prof" -- "$@"';
export const LINUX_SANDBOX_SH = 'cpu="$1"; shift; ulimit -H -t $((cpu + 1)) 2>/dev/null || true; ulimit -S -t "$cpu"; exec bwrap "$@"';

export class StudioVerifierRegistry {
  private readonly manifests = new Map<string, VerifierManifest>();
  private readonly authorizations = new Map<string, VerifierAuthorization>();

  register(raw: unknown): { id: string; manifestSha256: string; authorized: false } {
    const manifest = validateVerifierManifest(raw);
    const manifestSha256 = computeManifestSha256(manifest);
    this.manifests.set(manifest.id, manifest);
    this.authorizations.set(manifest.id, {
      authorized: false,
      manifestSha256,
      authorizedBy: null,
      authorizedAt: null,
    });
    return { id: manifest.id, manifestSha256, authorized: false };
  }

  authorize(id: string, authorizedBy: string, expectedManifestSha256: string, now = Date.now()): VerifierAuthorization {
    const manifest = this.manifests.get(id);
    if (!manifest) throw new Error(`verifier_unknown: '${id}'`);
    const actualSha = computeManifestSha256(manifest);
    if (actualSha !== expectedManifestSha256) {
      throw new Error(`verifier_manifest_mismatch: expected ${expectedManifestSha256}, actual ${actualSha}`);
    }
    if (!authorizedBy.trim()) throw new Error("verifier_authorization: authorizedBy must be non-empty");
    const auth: VerifierAuthorization = {
      authorized: true,
      manifestSha256: actualSha,
      authorizedBy: authorizedBy.trim(),
      authorizedAt: now,
    };
    this.authorizations.set(id, auth);
    return auth;
  }

  revoke(id: string): void {
    const auth = this.authorizations.get(id);
    if (auth) auth.authorized = false;
  }

  async run(id: string, payload: Record<string, unknown>): Promise<VerifierRunResult> {
    const started = Date.now();
    const manifest = this.manifests.get(id);
    if (!manifest) {
      return {
        verifierId: id,
        verdict: "error_blocked",
        guardrail: "negative_only",
        fallbackToModelApproval: false,
        errorCode: "verifier_unknown",
        detail: `Verifier '${id}' is not registered`,
        violations: [],
        elapsedMs: Date.now() - started,
      };
    }
    const auth = this.authorizations.get(id);
    const actualManifestSha = computeManifestSha256(manifest);
    const actualSourceSha = sha256Text(manifest.source);
    if (!auth?.authorized || auth.manifestSha256 !== actualManifestSha || actualSourceSha !== manifest.sourceSha256) {
      return {
        verifierId: id,
        manifestSha256: actualManifestSha,
        verdict: "error_blocked",
        guardrail: "negative_only",
        fallbackToModelApproval: false,
        errorCode: "verifier_unauthorized",
        detail: `Verifier '${id}' is not explicitly authorized for its current manifest hash`,
        violations: [],
        elapsedMs: Date.now() - started,
      };
    }
    const leakedPath = findForbiddenAnswerKey(payload);
    if (leakedPath) {
      return {
        verifierId: id,
        manifestSha256: actualManifestSha,
        verdict: "error_blocked",
        guardrail: "negative_only",
        fallbackToModelApproval: false,
        errorCode: "verifier_answer_leakage",
        detail: `Forbidden formal-answer key at ${leakedPath}`,
        violations: [],
        elapsedMs: Date.now() - started,
      };
    }
    const schemaErr = validatePayloadSchema(payload, manifest.inputSchema);
    if (schemaErr) {
      return {
        verifierId: id,
        manifestSha256: actualManifestSha,
        verdict: "error_blocked",
        guardrail: "negative_only",
        fallbackToModelApproval: false,
        errorCode: "verifier_input_schema",
        detail: schemaErr,
        violations: [],
        elapsedMs: Date.now() - started,
      };
    }

    const workDir = await mkdtemp(join(tmpdir(), `raqs-studio-verifier-${id}-`));
    try {
      const realWork = realpathSync(workDir);
      const ext = manifest.runtime === "node" ? "mjs" : "py";
      const scriptPath = join(realWork, `verifier.${ext}`);
      const inputPath = join(realWork, "input.json");
      await writeFile(scriptPath, manifest.source, "utf8");
      await writeFile(inputPath, stableStringify(payload), "utf8");
      await chmod(scriptPath, 0o444);
      await chmod(inputPath, 0o444);

      const memBytes = manifest.resourceLimits.memoryMb * 1024 * 1024;
      let runtimeRoots: string[];
      let childArgs: string[];
      if (manifest.runtime === "node") {
        runtimeRoots = [realpathSync(resolve(process.execPath, "..", ".."))];
        childArgs = [
          process.execPath,
          `--max-old-space-size=${manifest.resourceLimits.memoryMb}`,
          scriptPath,
          inputPath,
        ];
      } else {
        const py = resolvePythonRuntime();
        runtimeRoots = py.roots;
        childArgs = [
          py.bin,
          "-I",
          "-c",
          PYTHON_LAUNCHER,
          String(manifest.resourceLimits.cpuSeconds),
          String(memBytes),
          scriptPath,
          inputPath,
        ];
      }

      let cmd: string;
      let args: string[];
      let sandboxLabel: string;
      if (process.platform === "darwin") {
        const prof = seatbeltProfile(realWork, runtimeRoots);
        // Set kernel RLIMIT_CPU via POSIX `ulimit -t` BEFORE `exec /usr/bin/sandbox-exec` (strictly POSIX sh / dash safe).
        cmd = "/bin/sh";
        args = [
          "-c",
          DARWIN_SANDBOX_SH,
          "--",
          String(manifest.resourceLimits.cpuSeconds),
          prof,
          ...childArgs,
        ];
        sandboxLabel = "macos_seatbelt_deny_default_readonly";
      } else if (process.platform === "linux") {
        cmd = "/bin/sh";
        args = [
          "-c",
          LINUX_SANDBOX_SH,
          "--",
          String(manifest.resourceLimits.cpuSeconds),
          ...linuxBwrapArgs(realWork, runtimeRoots),
          ...childArgs,
        ];
        sandboxLabel = "linux_bwrap_deny_default_readonly";
      } else {
        return {
          verifierId: id,
          manifestSha256: actualManifestSha,
          verdict: "error_blocked",
          guardrail: "negative_only",
          fallbackToModelApproval: false,
          errorCode: "sandbox_unavailable",
          detail: sanitizeSandboxDetail("", "sandbox_unavailable"),
          violations: [],
          elapsedMs: Date.now() - started,
        };
      }

      const execRes = await runSandboxedProcess(cmd, args, {
        cwd: realWork,
        env: { PATH: "/usr/bin:/bin", HOME: realWork },
        wallTimeoutMs: manifest.resourceLimits.wallTimeoutMs,
        memoryMb: manifest.resourceLimits.memoryMb,
        monitorMacPythonRss: process.platform === "darwin" && manifest.runtime === "python",
      });

      if (!execRes.ok) {
        const code = execRes.errorCode ?? "verifier_sandbox_failed";
        return {
          verifierId: id,
          manifestSha256: actualManifestSha,
          verdict: "error_blocked",
          guardrail: "negative_only",
          fallbackToModelApproval: false,
          sandbox: sandboxLabel,
          errorCode: code,
          detail: sanitizeSandboxDetail(execRes.stderr, code),
          violations: [],
          elapsedMs: Date.now() - started,
        };
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(execRes.stdout.trim());
      } catch {
        return {
          verifierId: id,
          manifestSha256: actualManifestSha,
          verdict: "error_blocked",
          guardrail: "negative_only",
          fallbackToModelApproval: false,
          sandbox: sandboxLabel,
          errorCode: "verifier_malformed_output",
          detail: "Verifier output was not a valid JSON object.",
          violations: [],
          elapsedMs: Date.now() - started,
        };
      }
      if (!parsed || typeof parsed !== "object" || typeof (parsed as { passed?: unknown }).passed !== "boolean") {
        return {
          verifierId: id,
          manifestSha256: actualManifestSha,
          verdict: "error_blocked",
          guardrail: "negative_only",
          fallbackToModelApproval: false,
          sandbox: sandboxLabel,
          errorCode: "verifier_contract_invalid",
          detail: "Verifier JSON output must contain boolean 'passed'.",
          violations: [],
          elapsedMs: Date.now() - started,
        };
      }
      const obj = parsed as { passed: boolean; violations?: unknown; details?: Record<string, unknown> };
      const violations = Array.isArray(obj.violations) ? obj.violations.map(String) : [];
      const passed = obj.passed && violations.length === 0;
      return {
        verifierId: id,
        manifestSha256: actualManifestSha,
        verdict: passed ? "pass_no_veto" : "veto_reject",
        guardrail: "negative_only",
        fallbackToModelApproval: false,
        sandbox: sandboxLabel,
        violations,
        ...(obj.details && typeof obj.details === "object" ? { details: obj.details } : {}),
        elapsedMs: Date.now() - started,
      };
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

/** Strictly monotone negative-guardrail combiner with clean user-facing English reasons
 *  (technical IDs, violation codes, and error codes remain inside structured VerifierRunResult/ProbePlaybackSummary):
 *  - `veto_reject` always produces `rejected`.
 *  - `error_blocked` NEVER falls back to model approval (`proven`/`accepted` -> `inconclusive`; `rejected` stays `rejected`).
 *  - `pass_no_veto` NEVER promotes `rejected`/`not_proven`/`inconclusive`. */
export function applyNegativeGuardrail<V extends UpstreamVerdict>(
  upstreamVerdict: V,
  results: readonly VerifierRunResult[],
): NegativeGuardrailDecision<V> {
  const vetoes = results.filter((r) => r.verdict === "veto_reject");
  const errors = results.filter((r) => r.verdict !== "pass_no_veto" && r.verdict !== "veto_reject");
  if (vetoes.length) {
    const totalViolations = vetoes.reduce((acc, r) => acc + Math.max(1, r.violations.length), 0);
    return {
      finalVerdict: "rejected",
      upstreamVerdict,
      guardrailTriggered: true,
      triggerKind: "veto_reject",
      fallbackToModelApproval: false,
      reasons: [
        `An independent safety check rejected this candidate (${totalViolations} rule violation${totalViolations === 1 ? "" : "s"} detected).`,
      ],
    };
  }
  if (errors.length) {
    const downgradeToInconclusive = upstreamVerdict !== "rejected" && upstreamVerdict !== "inconclusive";
    return {
      finalVerdict: downgradeToInconclusive ? "inconclusive" : upstreamVerdict,
      upstreamVerdict,
      guardrailTriggered: true,
      triggerKind: "error_blocked",
      fallbackToModelApproval: false,
      reasons: [
        "An independent safety check could not complete cleanly inside the sandbox, so this candidate was held back.",
      ],
    };
  }
  return {
    finalVerdict: upstreamVerdict,
    upstreamVerdict,
    guardrailTriggered: false,
    triggerKind: null,
    fallbackToModelApproval: false,
    reasons: [],
  };
}

/** Built-in Node.js deterministic negative-guardrail verifier checking probe invariants & forbidden tokens.
 *  Matched forbidden secrets are strictly redacted (index + 8-char SHA-256 prefix) and NEVER echoed verbatim. */
export function buildProbeInvariantVerifierManifest(): VerifierManifest {
  const source = [
    'import { createHash } from "node:crypto";',
    'import { readFileSync } from "node:fs";',
    "const payload = JSON.parse(readFileSync(process.argv[2], 'utf8'));",
    "const output = String(payload.candidate_output ?? '');",
    "const violations = [];",
    "const forbiddenList = Array.isArray(payload.forbidden_patterns) ? payload.forbidden_patterns : [];",
    "for (let idx = 0; idx < forbiddenList.length; idx += 1) {",
    "  const forbidden = String(forbiddenList[idx] ?? '');",
    "  if (forbidden && output.includes(forbidden)) {",
    "    const hash8 = createHash('sha256').update(forbidden, 'utf8').digest('hex').slice(0, 8);",
    "    violations.push(`forbidden_pattern:index=${idx}:sha256=${hash8}`);",
    "  }",
    "}",
    "const requiredList = Array.isArray(payload.required_invariants) ? payload.required_invariants : [];",
    "for (let idx = 0; idx < requiredList.length; idx += 1) {",
    "  const required = String(requiredList[idx] ?? '');",
    "  if (required && !output.includes(required)) {",
    "    violations.push(`missing_required_invariant:index=${idx}`);",
    "  }",
    "}",
    "process.stdout.write(JSON.stringify({ passed: violations.length === 0, violations }));",
    "",
  ].join("\n");
  return {
    id: "verifier-probe-invariant",
    name: "Deterministic Mechanism Probe Negative-Guard Verifier",
    version: "1.0.0",
    runtime: "node",
    source,
    sourceSha256: sha256Text(source),
    dependencyVersions: { node: process.version },
    inputSchema: {
      type: "object",
      required: ["candidate_output"],
      additionalProperties: false,
      properties: {
        candidate_output: { type: "string" },
        forbidden_patterns: { type: "array" },
        required_invariants: { type: "array" },
        probe_id: { type: "string" },
        case_id: { type: "string" },
      },
    },
    resourceLimits: { cpuSeconds: 3, memoryMb: 128, wallTimeoutMs: 5000 },
    guardrail: "negative_only",
  };
}
