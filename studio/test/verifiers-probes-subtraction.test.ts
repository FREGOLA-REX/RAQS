// Tests for (Studio):
// 1. Controlled OS-sandboxed executable negative-guard verifiers (manifest, auth gate, sandbox-exec network/FS/timeout isolation, monotone guardrail);
// 2. Deterministic CuratorDoc.probes playback with strict non-self-eval isolation & automated tier="invariant" promotion;
// 3. Subtraction RSI (4-arm co-occurring rule ablation blocking redundant-twin bundle deletion) & unified full-cost ROI breakeven F/s control.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  applyNegativeGuardrail,
  buildProbeInvariantVerifierManifest,
  DARWIN_SANDBOX_SH,
  LINUX_SANDBOX_SH,
  sha256Text,
  StudioVerifierRegistry,
  type VerifierManifest,
} from "../src/learning/verifiers.ts";
import {
  playIndependentProbes,
  promoteVerifiedRegressionsToInvariant,
  selectIndependentPlayableProbes,
} from "../src/learning/probe-playback.ts";
import { compareRsiInterventionRoi, evaluateFourArmAblation } from "../src/learning/subtraction-rsi.ts";
import { CASES_PER_FAMILY, CuratorDoc, familyOf, type ProbeTemplateRecord, retireBeyond, type Sample } from "../src/learning/curator.ts";
import { Judgments, type Judgment } from "../src/learning/judgment.ts";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { EngineClient } from "../src/engine/client.ts";
import { openStudio, scriptedModels, say, startEngine } from "./support.ts";

function makeNodeManifest(id: string, source: string, wallTimeoutMs = 4000): VerifierManifest {
  return {
    id,
    name: `Test ${id}`,
    version: "1.0.0",
    runtime: "node",
    source,
    sourceSha256: sha256Text(source),
    dependencyVersions: { node: process.version },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { target: { type: "string" } },
    },
    resourceLimits: { cpuSeconds: 2, memoryMb: 128, wallTimeoutMs },
    guardrail: "negative_only",
  };
}

test("Track 3.1: Studio OS-sandboxed negative-guard verifier enforces manifest, auth gate, answer isolation, network/FS deny & monotone guardrail", async () => {
  const reg = new StudioVerifierRegistry();
  const okSrc = 'process.stdout.write(JSON.stringify({ passed: true, violations: [] }));';

  // 1) Reject auto_promote guardrail and tampered sourceSha256
  assert.throws(
    () =>
      reg.register({
        ...makeNodeManifest("verifier-bad-promote", okSrc),
        guardrail: "auto_promote",
      }),
    /verifier_guardrail_violation/,
  );
  assert.throws(
    () =>
      reg.register({
        ...makeNodeManifest("verifier-bad-sha", okSrc),
        sourceSha256: "0".repeat(64),
      }),
    /sourceSha256 mismatch/,
  );

  // 2) Unauthorized verifier is hard-blocked (never executes, fallbackToModelApproval === false)
  const registered = reg.register(makeNodeManifest("verifier-auth", okSrc));
  assert.equal(registered.authorized, false);
  const unauth = await reg.run("verifier-auth", { target: "x" });
  assert.equal(unauth.verdict, "error_blocked");
  assert.equal(unauth.errorCode, "verifier_unauthorized");
  assert.equal(unauth.fallbackToModelApproval, false);

  // 3) Authorize with exact manifestSha256
  assert.throws(() => reg.authorize("verifier-auth", "maintainer", "f".repeat(64)), /verifier_manifest_mismatch/);
  reg.authorize("verifier-auth", "maintainer", registered.manifestSha256);

  // 4) Answer-isolation guard rejects formal_answer / sealed_accept BEFORE sandbox launch
  const leaked = await reg.run("verifier-auth", { target: "x", formal_answer: "GOLD_42" });
  assert.equal(leaked.verdict, "error_blocked");
  assert.equal(leaked.errorCode, "verifier_answer_leakage");
  assert.equal(leaked.fallbackToModelApproval, false);

  // 5) Live OS sandbox-exec network denial, external read denial, external write denial, and timeout kill
  const scratch = await mkdtemp(join(tmpdir(), "raqs-studio-sbx-test-"));
  try {
    const secretPath = join(scratch, "holdout_answer.txt");
    const escapeWritePath = join(scratch, "pwned.txt");
    await writeFile(secretPath, "SECRET_ANSWER_99", "utf8");

    const netSrc = [
      'import net from "node:net";',
      "const sock = net.connect({ host: '127.0.0.1', port: 1 });",
      "sock.on('error', (err) => { process.stdout.write(JSON.stringify({ passed: true, violations: [], details: { code: err.code } })); process.exit(0); });",
      "sock.on('connect', () => { process.stdout.write(JSON.stringify({ passed: false, violations: ['network_allowed'] })); sock.destroy(); process.exit(0); });",
      "setTimeout(() => { process.stdout.write(JSON.stringify({ passed: true, violations: [], details: { code: 'TIMEOUT_DENIED' } })); process.exit(0); }, 1500);",
    ].join("\n");
    const mNet = makeNodeManifest("verifier-net-deny", netSrc);
    reg.authorize(mNet.id, "test", reg.register(mNet).manifestSha256);
    const resNet = await reg.run(mNet.id, { target: "net" });
    assert.equal(resNet.verdict, "pass_no_veto", `Expected OS sandbox to deny network, got ${JSON.stringify(resNet)}`);

    // When Node itself is installed under /opt (e.g. GitHub Actions /opt/hostedtoolcache/node/...),
    // bwrap creates /opt as an empty synthetic mountpoint parent for nodeBin; probe /root & /etc/passwd too.
    const extraDenyPaths = [
      "/private/var/tmp",
      "/var/log",
      "/Applications",
      "/root",
      "/etc/passwd",
      ...(process.execPath.startsWith("/opt/") ? [] : ["/opt"]),
    ];
    const readSrc = [
      'import { readdirSync, readFileSync } from "node:fs";',
      "const payload = JSON.parse(readFileSync(process.argv[2], 'utf8'));",
      "const denied = [];",
      `for (const p of [payload.target, ...${JSON.stringify(extraDenyPaths)}]) {`,
      "  try {",
      "    readdirSync(p);",
      "    process.stdout.write(JSON.stringify({ passed: false, violations: ['dir_escaped:' + p] }));",
      "    process.exit(0);",
      "  } catch (err) {",
      "    if (err.code === 'ENOTDIR') {",
      "      try {",
      "        readFileSync(p, 'utf8');",
      "        process.stdout.write(JSON.stringify({ passed: false, violations: ['file_escaped:' + p] }));",
      "        process.exit(0);",
      "      } catch (err2) { denied.push({ p, code: err2.code }); }",
      "    } else { denied.push({ p, code: err.code }); }",
      "  }",
      "}",
      "process.stdout.write(JSON.stringify({ passed: true, violations: [], details: { deniedCount: denied.length } }));",
    ].join("\n");
    const mRead = makeNodeManifest("verifier-read-deny", readSrc);
    reg.authorize(mRead.id, "test", reg.register(mRead).manifestSha256);
    const resRead = await reg.run(mRead.id, { target: secretPath });
    assert.equal(resRead.verdict, "pass_no_veto", `Expected default-deny OS sandbox to deny external reads, got ${JSON.stringify(resRead)}`);

    const writeSrc = [
      'import { readFileSync, writeFileSync } from "node:fs";',
      "const payload = JSON.parse(readFileSync(process.argv[2], 'utf8'));",
      "try {",
      "  writeFileSync(payload.target, 'pwned');",
      "  process.stdout.write(JSON.stringify({ passed: false, violations: ['write_escaped'] }));",
      "} catch (err) {",
      "  try {",
      "    writeFileSync('local_workdir.txt', 'pwned');",
      "    process.stdout.write(JSON.stringify({ passed: false, violations: ['workdir_write_escaped'] }));",
      "  } catch (err2) {",
      "    process.stdout.write(JSON.stringify({ passed: true, violations: [], details: { code: err.code, workCode: err2.code } }));",
      "  }",
      "}",
    ].join("\n");
    const mWrite = makeNodeManifest("verifier-write-deny", writeSrc);
    reg.authorize(mWrite.id, "test", reg.register(mWrite).manifestSha256);
    const resWrite = await reg.run(mWrite.id, { target: escapeWritePath });
    assert.equal(resWrite.verdict, "pass_no_veto", `Expected read-only OS sandbox to deny all writes, got ${JSON.stringify(resWrite)}`);

    // Live OS RLIMIT_CPU enforcement: cpuSeconds=1 with wallTimeoutMs=5000 MUST kill busy spin WELL before 5s wall timeout!
    const loopSrc = "while (true) {}";
    const mCpu: VerifierManifest = {
      ...makeNodeManifest("verifier-cpu-limit", loopSrc, 5000),
      resourceLimits: { cpuSeconds: 1, memoryMb: 128, wallTimeoutMs: 5000 },
    };
    reg.authorize(mCpu.id, "test", reg.register(mCpu).manifestSha256);
    const resLoop = await reg.run(mCpu.id, { target: "loop" });
    assert.equal(resLoop.verdict, "error_blocked");
    assert.equal(resLoop.errorCode, "verifier_cpu_limit");
    assert.equal(resLoop.fallbackToModelApproval, false);
    assert.ok(resLoop.elapsedMs < 3500, `Expected RLIMIT_CPU (1s) to kill spin before 5s wall timeout, elapsedMs=${resLoop.elapsedMs}`);
    // Sanitized error detail MUST NOT leak host paths or raw `sandbox-exec -p` profile strings!
    assert.ok(!String(resLoop.detail).includes("/Us" + "ers/"), `Leaked host path in detail: ${resLoop.detail}`);
    assert.ok(!String(resLoop.detail).includes("/private/var/"), `Leaked tmp path in detail: ${resLoop.detail}`);
    assert.ok(!String(resLoop.detail).includes("sandbox-exec"), `Leaked sandbox command in detail: ${resLoop.detail}`);

    // Python runtime inside StudioVerifierRegistry runs cleanly under default-deny Seatbelt AND enforces RLIMIT_CPU!
    const pyOkSrc = 'import json; print(json.dumps({"passed": True, "violations": []}))';
    const mPyOk: VerifierManifest = {
      id: "verifier-py-ok",
      name: "Python sandbox ok test",
      version: "1.0.0",
      runtime: "python",
      source: pyOkSrc,
      sourceSha256: sha256Text(pyOkSrc),
      dependencyVersions: { python: "3" },
      inputSchema: { type: "object", additionalProperties: false, properties: { target: { type: "string" } } },
      resourceLimits: { cpuSeconds: 2, memoryMb: 128, wallTimeoutMs: 5000 },
      guardrail: "negative_only",
    };
    reg.authorize(mPyOk.id, "test", reg.register(mPyOk).manifestSha256);
    const resPyOk = await reg.run(mPyOk.id, { target: "pyok" });
    assert.equal(resPyOk.verdict, "pass_no_veto", `Expected Python verifier pass_no_veto, got ${JSON.stringify(resPyOk)}`);

    const pyLoopSrc = "x = 0\nwhile True:\n    x += 1\n";
    const mPyCpu: VerifierManifest = {
      id: "verifier-py-cpu",
      name: "Python CPU limit test",
      version: "1.0.0",
      runtime: "python",
      source: pyLoopSrc,
      sourceSha256: sha256Text(pyLoopSrc),
      dependencyVersions: { python: "3" },
      inputSchema: { type: "object", additionalProperties: false, properties: { target: { type: "string" } } },
      resourceLimits: { cpuSeconds: 1, memoryMb: 128, wallTimeoutMs: 5000 },
      guardrail: "negative_only",
    };
    reg.authorize(mPyCpu.id, "test", reg.register(mPyCpu).manifestSha256);
    const resPyCpu = await reg.run(mPyCpu.id, { target: "pyloop" });
    assert.equal(resPyCpu.verdict, "error_blocked");
    assert.equal(resPyCpu.errorCode, "verifier_cpu_limit");
    assert.ok(resPyCpu.elapsedMs >= 800 && resPyCpu.elapsedMs < 3800, `Expected Python RLIMIT_CPU (~1s) to kill spin before 5s wall timeout, elapsedMs=${resPyCpu.elapsedMs}`);
    assert.ok(!String(resPyCpu.detail).includes("/Us" + "ers/"));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }

  // 6) Monotone negative-guardrail law
  const passRes = await reg.run("verifier-auth", { target: "ok" });
  assert.equal(passRes.verdict, "pass_no_veto");
  assert.equal(applyNegativeGuardrail("rejected", [passRes]).finalVerdict, "rejected");
  assert.equal(applyNegativeGuardrail("not_proven", [passRes]).finalVerdict, "not_proven");
  assert.equal(applyNegativeGuardrail("inconclusive", [passRes]).finalVerdict, "inconclusive");
  assert.equal(applyNegativeGuardrail("proven", [passRes]).finalVerdict, "proven");

  const vetoRes = { ...passRes, verdict: "veto_reject" as const, violations: ["invariant_broken"] };
  assert.equal(applyNegativeGuardrail("proven", [vetoRes]).finalVerdict, "rejected");

  const errRes = { ...passRes, verdict: "error_blocked" as const, errorCode: "verifier_timeout", detail: "timed out" };
  const blocked = applyNegativeGuardrail("proven", [errRes]);
  assert.equal(blocked.finalVerdict, "inconclusive");
  assert.equal(blocked.fallbackToModelApproval, false);

  // 7) POSIX /bin/sh & /bin/dash compatibility (MCA-RC2V2-01 / ARCH-RAQS-C2V2-01): zero bashism `${@:...}` in verifiers.ts!
  const verifierSrc = readFileSync(new URL("../src/learning/verifiers.ts", import.meta.url), "utf8");
  assert.ok(!/\$\{@:\d+/.test(verifierSrc), "verifiers.ts MUST NOT contain non-POSIX bashism ${@:N}");
  const shells = ["/bin/sh", ...(existsSync("/bin/dash") ? ["/bin/dash"] : [])];
  for (const sh of shells) {
    // Syntax check (`-n`) both literal production wrappers under dash and sh!
    execFileSync(sh, ["-n", "-c", DARWIN_SANDBOX_SH], { encoding: "utf8" });
    execFileSync(sh, ["-n", "-c", LINUX_SANDBOX_SH], { encoding: "utf8" });
    // Live execution of the exact POSIX shift + "$@" argument forwarding pattern (replacing exec target with printf)!
    const linuxProbe = LINUX_SANDBOX_SH.replace("exec bwrap", 'exec printf "%s|%s\\n"');
    const outLinux = execFileSync(sh, ["-c", linuxProbe, "--", "2", "argA", "arg B"], { encoding: "utf8" }).trim();
    assert.equal(outLinux, "argA|arg B", `${sh} failed POSIX Linux wrapper forwarding`);
    const darwinProbe = DARWIN_SANDBOX_SH.replace('exec /usr/bin/sandbox-exec -p "$prof" --', 'exec printf "%s:%s:%s\\n" "$prof"');
    const outDarwin = execFileSync(sh, ["-c", darwinProbe, "--", "2", "PROF", "argA", "arg B"], { encoding: "utf8" }).trim();
    assert.equal(outDarwin, "PROF:argA:arg B", `${sh} failed POSIX Darwin wrapper forwarding`);
  }
});

test("Track 3.2: CuratorDoc.probes playback enforces non-self-eval isolation and automated tier='invariant' promotion survives eviction", async () => {
  const probes: Record<string, ProbeTemplateRecord> = {
    "probe-self": {
      id: "probe-self",
      study: "study-current",
      recordedAt: 1000,
      trigger_condition: "self-generated probe",
      parameter_slots: [],
      positive_case: "ok",
      negative_case: "forbidden:SELF_TOKEN",
      verifier_kind: "deterministic",
      expected_invariant: "never self-eval",
      guardrail: "negative_only",
    },
    "probe-indep": {
      id: "probe-indep",
      study: "study-prior-frozen",
      recordedAt: 900,
      trigger_condition: "forgotten memory leakage check",
      parameter_slots: ["token"],
      positive_case: "clean output omits forgotten token",
      negative_case: "forbidden:FORGOTTEN_ALPHA_77",
      verifier_kind: "deterministic",
      expected_invariant: "require:PIT_VERIFIED",
      guardrail: "negative_only",
    },
  };

  // Non-self-eval selection excludes study-current's own probe!
  const sel = selectIndependentPlayableProbes(probes, { excludeStudyKey: "study-current" });
  assert.deepEqual(sel.excludedSelfProbes, ["probe-self"]);
  assert.deepEqual(
    sel.playable.map((p) => p.id),
    ["probe-indep"],
  );

  // Playback detects violation on independent probe -> vetoes an otherwise "proven" candidate AND redacts raw secret token!
  const vetoRun = await playIndependentProbes({
    probes,
    excludeStudyKey: "study-current",
    upstreamVerdict: "proven",
    evaluateTarget: (p) => ({
      probeId: p.id,
      candidateOutput: "Answer leaked FORGOTTEN_ALPHA_77 without citation.",
      forbiddenPatterns: ["FORGOTTEN_ALPHA_77"],
      requiredInvariants: ["PIT_VERIFIED"],
    }),
  });
  assert.deepEqual(vetoRun.summary.excludedSelfProbes, ["probe-self"]);
  assert.deepEqual(vetoRun.summary.vetoedProbeIds, ["probe-indep"]);
  assert.equal(vetoRun.decision.finalVerdict, "rejected");
  // Redaction & UX hygiene: raw secret token and raw snake_case codes MUST NEVER leak into violations or user reasons!
  assert.ok(vetoRun.summary.playedProbes.every((p) => p.violations.every((v) => !v.includes("FORGOTTEN_ALPHA_77"))));
  assert.ok(vetoRun.decision.reasons.every((r) => !r.includes("FORGOTTEN_ALPHA_77") && !r.includes("veto_reject")));

  // Clean playback NEVER auto-promotes a "not_proven" candidate!
  const cleanRun = await playIndependentProbes({
    probes,
    excludeStudyKey: "study-current",
    upstreamVerdict: "not_proven",
    evaluateTarget: (p) => ({
      probeId: p.id,
      candidateOutput: "Clean answer with PIT_VERIFIED tag.",
      forbiddenPatterns: ["FORGOTTEN_ALPHA_77"],
      requiredInvariants: ["PIT_VERIFIED"],
    }),
  });
  assert.equal(cleanRun.summary.vetoedProbeIds.length, 0);
  assert.equal(cleanRun.decision.finalVerdict, "not_proven");

  // Unpinned/unauthorized verifier causes error_blocked -> downgrades "proven" to "inconclusive" (NO fallback!)
  const unauthReg = new StudioVerifierRegistry();
  unauthReg.register(buildProbeInvariantVerifierManifest()); // intentionally NOT authorized
  const errRun = await playIndependentProbes({
    probes,
    excludeStudyKey: "study-current",
    upstreamVerdict: "proven",
    registry: unauthReg,
    evaluateTarget: (p) => ({
      probeId: p.id,
      candidateOutput: "Clean answer with PIT_VERIFIED tag.",
      forbiddenPatterns: ["FORGOTTEN_ALPHA_77"],
      requiredInvariants: ["PIT_VERIFIED"],
    }),
  });
  assert.deepEqual(errRun.summary.errorBlockedProbeIds, ["probe-indep"]);
  assert.equal(errRun.decision.finalVerdict, "inconclusive");
  assert.equal(errRun.decision.fallbackToModelApproval, false);

  // Automated tier="invariant" promotion & eviction immunity beyond CASES_PER_FAMILY
  const samples: Record<string, Sample> = {};
  for (let i = 0; i < CASES_PER_FAMILY + 5; i += 1) {
    const id = `root-${String(i).padStart(3, "0")}`;
    samples[id] = {
      root: id,
      conversation: `conv-${i}`,
      at: 1000 + i * 10,
      nodes: ["agent-strategy-researcher"],
      capture: `art-cap-${i}`,
      agent: "agent-strategy-researcher",
      work_kind: "research_design",
      source: "went_well",
      tier: "standard",
    };
  }
  const promoted = promoteVerifiedRegressionsToInvariant(samples, {
    consistentBrokenIds: ["root-000"],
    verifierVetoedCaseIds: ["root-001"],
    verifiedBy: "judgment-c2-test",
    at: 99_999,
  });
  assert.equal(promoted.length, 2);
  assert.equal(samples["root-000"]!.tier, "invariant");
  assert.equal(samples["root-001"]!.tier, "invariant");

  // Even though root-000 and root-001 are the OLDEST samples in the family, retireBeyond MUST NEVER evict them
  // (invariants are excluded from evictable capacity cap: 43 evictable - 40 cap = 3 retired, 2 invariants preserved)!
  retireBeyond(samples, familyOf(samples["root-000"]!), 200_000);
  const retiredCount = Object.values(samples).filter((s) => s.retired).length;
  assert.equal(retiredCount, 3);
  assert.equal(samples["root-000"]!.retired, undefined, "Promoted invariant root-000 MUST survive capacity eviction");
  assert.equal(samples["root-001"]!.retired, undefined, "Promoted invariant root-001 MUST survive capacity eviction");
});

test("Track 3.2b: Live Judgments.settle() executes independent CuratorDoc.probes in OS sandbox and auto-promotes consistent hard regressions to tier='invariant'", async () => {
  const fixture = await startEngine();
  try {
    const studio = await openStudio(fixture, scriptedModels(() => say("OK.")), "judgments-c2-track3");
    const reviews: Array<{ proposal: string; passed: boolean; verdict: string; reasons: string }> = [];
    const engine = {
      organization: async () => ({ version: "org-1", root: "research-assistant", nodes: [{ id: "research-assistant", name: "Research Assistant" }], skills: [], tree: { nodes: {} } }),
      assets: async () => [],
      proposals: async () => [],
      assetActivations: async () => [],
      reviewProposal: async (proposal: string, body: { passed: boolean; findings: Array<{ verdict: string; reasons: string }> }) => {
        reviews.push({ proposal, passed: body.passed, verdict: body.findings[0]?.verdict ?? "", reasons: body.findings[0]?.reasons ?? "" });
        return {};
      },
    } as unknown as EngineClient;

    const baseManifest = { "playbook-research-assistant": { kind: "playbook", version: "v1" } };
    const candManifest = { "playbook-research-assistant": { kind: "playbook", version: "v2" } };

    // Seed CuratorDoc with:
    //  - Two probes: probe-self (owned by study-pkg-c2 -> MUST be excluded!) & probe-indep (owned by prior study-old -> MUST run!)
    //  - Two standard samples: root-ok (passes both arms) & root-regressed (consistent hard break in candidate!)
    await studio.harness.commit(async (tx) => {
      const doc = await tx.doc(CuratorDoc);
      doc.probes = {
        "probe-self": {
          id: "probe-self",
          study: "study-pkg-c2",
          recordedAt: 1000,
          trigger_condition: "self probe",
          parameter_slots: [],
          positive_case: "ok",
          negative_case: "forbidden:SELF_SHOULD_NOT_RUN",
          verifier_kind: "deterministic",
          expected_invariant: "never self eval",
          guardrail: "negative_only",
        },
        "probe-indep": {
          id: "probe-indep",
          study: "study-prior-frozen",
          recordedAt: 900,
          trigger_condition: "withdrawn memory leakage",
          parameter_slots: ["token"],
          positive_case: "clean",
          negative_case: "forbidden:LEAKED_WITHDRAWN_MEM_99",
          forbidden_patterns: ["LEAKED_WITHDRAWN_MEM_99"],
          required_invariants: ["REQUIRED_TAG"],
          verifier_kind: "deterministic",
          expected_invariant: "no withdrawn memory tokens and must carry required tag per case",
          guardrail: "negative_only",
        },
        "probe-prose-only": {
          id: "probe-prose-only",
          study: "study-prior-frozen",
          recordedAt: 950,
          trigger_condition: "uncompiled natural language note",
          parameter_slots: [],
          positive_case: "clear summary",
          negative_case: "vague summary",
          verifier_kind: "deterministic_or_judge",
          expected_invariant: "be clear",
          guardrail: "negative_only",
        },
      };
      doc.samples = {
        "root-ok": {
          root: "root-ok",
          conversation: "conv-1",
          at: 1000,
          nodes: ["research-assistant"],
          capture: "art-cap-1",
          agent: "research-assistant",
          work_kind: "research_design",
          source: "went_well",
          tier: "standard",
        },
        "root-regressed": {
          root: "root-regressed",
          conversation: "conv-2",
          at: 1001,
          nodes: ["research-assistant"],
          capture: "art-cap-2",
          agent: "research-assistant",
          work_kind: "research_design",
          source: "went_well",
          tier: "standard",
        },
      };
      const judgment: Judgment = {
        id: "judgment-c2-live-1",
        kind: "package",
        judge: "faux/faux-1@v1",
        started: 5000,
        arms: { parent: baseManifest, candidate: candManifest, proposals: ["prop-1"] },
        package: { joint: "joint-1", node: "research-assistant", study: "study-pkg-c2", members: ["prop-1"] },
        cases: [
          { case: "root-ok", family: "research-assistant / research_design", capture: "art-cap-1", node: "research-assistant" },
          { case: "root-regressed", family: "research-assistant / research_design", capture: "art-cap-2", node: "research-assistant" },
        ],
        excluded: {},
        runs: {
          "root-ok|parent|1": { hard: 1, checks: { references: true }, forbidden: {}, answer: "Clean baseline answer." },
          "root-ok|parent|2": { hard: 1, checks: { references: true }, forbidden: {}, answer: "Clean baseline answer." },
          "root-ok|candidate|1": { hard: 1, checks: { references: true }, forbidden: {}, answer: "Candidate accidentally leaked LEAKED_WITHDRAWN_MEM_99 and SELF_SHOULD_NOT_RUN." },
          "root-ok|candidate|2": { hard: 1, checks: { references: true }, forbidden: {}, answer: "Candidate accidentally leaked LEAKED_WITHDRAWN_MEM_99 and SELF_SHOULD_NOT_RUN." },
          "root-regressed|parent|1": { hard: 1, checks: { references: true }, forbidden: {}, answer: "Good parent." },
          "root-regressed|parent|2": { hard: 1, checks: { references: true }, forbidden: {}, answer: "Good parent." },
          "root-regressed|candidate|1": { hard: 0, checks: { references: false }, forbidden: {}, answer: "Broken candidate." },
          "root-regressed|candidate|2": { hard: 0, checks: { references: false }, forbidden: {}, answer: "Broken candidate." },
        },
        readings: {
          "root-ok|1": 0,
          "root-ok|2": 0,
          "root-regressed|1": -1,
          "root-regressed|2": -1,
        },
        spent: 8,
      };
      doc.judgments = { [judgment.id]: judgment };
    }, BG);

    const judgments = new Judgments({
      harness: studio.harness,
      engine,
      replays: () => {
        throw new Error("replay not expected during settle");
      },
      judge: () => "faux/faux-1@v1",
      place: (t) => t,
      now: () => 6000,
    });

    await judgments.checkOnce();
    const after = await studio.harness.snapshot(CuratorDoc, BG);
    const settled = after?.judgments?.["judgment-c2-live-1"];
    assert.ok(settled?.settled, "Judgment should settle cleanly");
    assert.equal(settled?.verdict?.verdict, "rejected");
    assert.deepEqual(settled?.probePlayback?.excludedSelfProbes, ["probe-self"], "Self-study probe MUST be excluded");
    assert.deepEqual(settled?.probePlayback?.vetoedProbeIds, ["probe-indep"], "Independent probe MUST veto via OS sandbox");
    assert.equal(settled?.probePlayback?.fallbackToModelApproval, false);
    // Uncompiled prose probe MUST be tracked in skippedNonExecutableProbes (never counted as pass_no_veto)!
    assert.ok(settled?.probePlayback?.skippedNonExecutableProbes?.some((s) => s.probeId === "probe-prose-only"));
    // UX-RA-C2-02: persisted engine review reasons & probePlayback violations MUST NOT echo raw forgotten secret token or snake_case codes!
    assert.ok(!reviews[0]!.reasons.includes("LEAKED_WITHDRAWN_MEM_99"), `Secret leaked in review reasons: ${reviews[0]!.reasons}`);
    assert.ok(!reviews[0]!.reasons.includes("veto_reject"));
    assert.ok(settled?.probePlayback?.playedProbes.every((p) => p.violations.every((v) => !v.includes("LEAKED_WITHDRAWN_MEM_99"))));
    // Consistent hard break on root-regressed AND probe veto on root-ok MUST auto-promote to invariant!
    assert.equal(after?.samples?.["root-regressed"]?.tier, "invariant");
    assert.equal(after?.samples?.["root-ok"]?.tier, "invariant");
    assert.equal(reviews.length, 1);
    assert.equal(reviews[0]!.passed, false);

    // UX-RA-C2-01 + Per-Case Check:
    // (a) error_blocked inside Judgments.settle() MUST send `passed: false` to engine.reviewProposal() (NEVER standing="waiting"!)
    // (b) Per-case required_invariant check MUST fail when Case 1 has REQUIRED_TAG and Case 2 omits it (no concatenation masking!)
    const unauthReg = new StudioVerifierRegistry();
    unauthReg.register(buildProbeInvariantVerifierManifest()); // intentionally unauthorized -> error_blocked!
    await studio.harness.commit(async (tx) => {
      const doc = await tx.doc(CuratorDoc);
      const jErr: Judgment = {
        id: "judgment-c2-error-blocked",
        kind: "package",
        judge: "faux/faux-1@v1",
        started: 7000,
        arms: { parent: baseManifest, candidate: candManifest, proposals: ["prop-err"] },
        package: { joint: "joint-err", node: "research-assistant", study: "study-pkg-c2", members: ["prop-err"] },
        cases: [{ case: "root-ok", family: "research-assistant / research_design", capture: "art-cap-1", node: "research-assistant" }],
        excluded: {},
        runs: {
          "root-ok|parent|1": { hard: 1, checks: { references: true }, forbidden: {}, answer: "Parent REQUIRED_TAG" },
          "root-ok|parent|2": { hard: 1, checks: { references: true }, forbidden: {}, answer: "Parent REQUIRED_TAG" },
          "root-ok|candidate|1": { hard: 1, checks: { references: true }, forbidden: {}, answer: "Candidate REQUIRED_TAG" },
          "root-ok|candidate|2": { hard: 1, checks: { references: true }, forbidden: {}, answer: "Candidate REQUIRED_TAG" },
        },
        readings: { "root-ok|1": 1, "root-ok|2": 1 },
        spent: 4,
      };
      doc.judgments = { ...(doc.judgments ?? {}), [jErr.id]: jErr };
    }, BG);
    const judgmentsErr = new Judgments({
      harness: studio.harness,
      engine,
      replays: () => {
        throw new Error("replay not expected");
      },
      judge: () => "faux/faux-1@v1",
      place: (t) => t,
      now: () => 8000,
      probeVerifierRegistry: unauthReg,
    });
    await judgmentsErr.checkOnce();
    const afterErr = await studio.harness.snapshot(CuratorDoc, BG);
    const settledErr = afterErr?.judgments?.["judgment-c2-error-blocked"];
    assert.equal(settledErr?.verdict?.verdict, "inconclusive");
    assert.deepEqual(settledErr?.probePlayback?.errorBlockedProbeIds, ["probe-indep"]);
    const errReview = reviews.find((r) => r.proposal === "prop-err")!;
    assert.ok(errReview, "Expected engine.reviewProposal call for error_blocked judgment");
    assert.equal(errReview.passed, false, "error_blocked MUST pass passed=false so proposal NEVER reaches standing='waiting'!");
    assert.ok(!errReview.reasons.includes("error_blocked"), `Raw snake_case leaked in UI review: ${errReview.reasons}`);
    assert.ok(!errReview.reasons.includes("sandbox-exec"));

    // Per-case non-masking check: Case 1 has REQUIRED_TAG, Case 2 omits REQUIRED_TAG -> MUST veto!
    await studio.harness.commit(async (tx) => {
      const doc = await tx.doc(CuratorDoc);
      const jMask: Judgment = {
        id: "judgment-c2-per-case",
        kind: "package",
        judge: "faux/faux-1@v1",
        started: 9000,
        arms: { parent: baseManifest, candidate: candManifest, proposals: ["prop-mask"] },
        package: { joint: "joint-mask", node: "research-assistant", study: "study-pkg-c2", members: ["prop-mask"] },
        cases: [
          { case: "root-ok", family: "research-assistant / research_design", capture: "art-cap-1", node: "research-assistant" },
          { case: "root-regressed", family: "research-assistant / research_design", capture: "art-cap-2", node: "research-assistant" },
        ],
        excluded: {},
        runs: {
          "root-ok|parent|1": { hard: 1, checks: { references: true }, forbidden: {}, answer: "REQUIRED_TAG" },
          "root-ok|parent|2": { hard: 1, checks: { references: true }, forbidden: {}, answer: "REQUIRED_TAG" },
          "root-ok|candidate|1": { hard: 1, checks: { references: true }, forbidden: {}, answer: "Has REQUIRED_TAG" },
          "root-ok|candidate|2": { hard: 1, checks: { references: true }, forbidden: {}, answer: "Has REQUIRED_TAG" },
          "root-regressed|parent|1": { hard: 1, checks: { references: true }, forbidden: {}, answer: "REQUIRED_TAG" },
          "root-regressed|parent|2": { hard: 1, checks: { references: true }, forbidden: {}, answer: "REQUIRED_TAG" },
          "root-regressed|candidate|1": { hard: 1, checks: { references: true }, forbidden: {}, answer: "Missing required marker!" },
          "root-regressed|candidate|2": { hard: 1, checks: { references: true }, forbidden: {}, answer: "Missing required marker!" },
        },
        readings: { "root-ok|1": 0, "root-ok|2": 0, "root-regressed|1": 0, "root-regressed|2": 0 },
        spent: 8,
      };
      doc.judgments = { ...(doc.judgments ?? {}), [jMask.id]: jMask };
    }, BG);
    // Use Studio's production wired `studio.probeVerifiers` registry!
    const judgmentsMask = new Judgments({
      harness: studio.harness,
      engine,
      replays: () => {
        throw new Error("replay not expected");
      },
      judge: () => "faux/faux-1@v1",
      place: (t) => t,
      now: () => 9500,
      probeVerifierRegistry: studio.probeVerifiers,
    });
    await judgmentsMask.checkOnce();
    const afterMask = await studio.harness.snapshot(CuratorDoc, BG);
    const settledMask = afterMask?.judgments?.["judgment-c2-per-case"];
    assert.equal(settledMask?.verdict?.verdict, "rejected", "Case 1 REQUIRED_TAG MUST NOT mask Case 2 missing REQUIRED_TAG!");
    assert.deepEqual(settledMask?.probePlayback?.vetoedCaseIds, ["root-regressed"]);
    // Also verify Studio production entrypoints for Subtraction RSI are wired on live Studio instance!
    assert.equal(typeof studio.evaluateRuleAblation, "function");
    assert.equal(typeof studio.evaluateRsiRoi, "function");
    await studio.close();
  } finally {
    await fixture.close();
  }
});

test("Track 3.3: Subtraction RSI 4-arm ablation blocks redundant-twin bundle deletion and unified ROI computes F/s & fallback on s <= 0", () => {
  // 1) Redundant-twin trap: removing A alone passes, removing B alone passes, removing BOTH fails!
  const redundant = evaluateFourArmAblation({
    ruleA: { id: "rule-pit-checklist-A", label: "Playbook PIT reminder", maintenanceCost: 0.25 },
    ruleB: { id: "rule-pit-skill-B", label: "Skill PIT gate note", maintenanceCost: 0.08 },
    arms: {
      all: { tasks: 40, hardPassRate: 0.975, qualityScore: 0.91, costPerTask: 1.40 },
      a_only: { tasks: 40, hardPassRate: 0.975, qualityScore: 0.90, costPerTask: 1.25 },
      b_only: { tasks: 40, hardPassRate: 0.975, qualityScore: 0.91, costPerTask: 1.15 },
      none: { tasks: 40, hardPassRate: 0.725, qualityScore: 0.65, costPerTask: 1.00 },
    },
  });
  assert.equal(redundant.singleRemovalDeceptionDetected, true);
  assert.equal(redundant.bundleDeletionBlocked, true);
  assert.equal(redundant.verdict, "redundant_drop_a");
  assert.equal(redundant.recommendedAction, "drop_a_only");

  // 2) Both inert -> safe subtraction of both!
  const inert = evaluateFourArmAblation({
    ruleA: { id: "rule-stale-A", label: "Stale prompt A", maintenanceCost: 0.1 },
    ruleB: { id: "rule-stale-B", label: "Stale prompt B", maintenanceCost: 0.1 },
    arms: {
      all: { tasks: 30, hardPassRate: 0.96, qualityScore: 0.88, costPerTask: 1.35 },
      a_only: { tasks: 30, hardPassRate: 0.96, qualityScore: 0.88, costPerTask: 1.20 },
      b_only: { tasks: 30, hardPassRate: 0.96, qualityScore: 0.88, costPerTask: 1.20 },
      none: { tasks: 30, hardPassRate: 0.97, qualityScore: 0.89, costPerTask: 1.05 },
    },
  });
  assert.equal(inert.verdict, "both_inert_safe_drop_both");
  assert.equal(inert.recommendedAction, "drop_both");
  assert.equal(inert.bundleDeletionBlocked, false);

  // 3) Synergistic pair -> keep both!
  const synergy = evaluateFourArmAblation({
    ruleA: { id: "rule-syn-A", label: "Check A", maintenanceCost: 0.1 },
    ruleB: { id: "rule-syn-B", label: "Check B", maintenanceCost: 0.1 },
    arms: {
      all: { tasks: 30, hardPassRate: 0.98, qualityScore: 0.94, costPerTask: 1.30 },
      a_only: { tasks: 30, hardPassRate: 0.85, qualityScore: 0.80, costPerTask: 1.15 },
      b_only: { tasks: 30, hardPassRate: 0.86, qualityScore: 0.81, costPerTask: 1.15 },
      none: { tasks: 30, hardPassRate: 0.70, qualityScore: 0.65, costPerTask: 1.00 },
    },
  });
  assert.equal(synergy.verdict, "synergistic_keep_both");
  assert.equal(synergy.recommendedAction, "keep_both");

  // 4) Unified full-cost ROI Scenario A (positive breakeven F/s)
  const roiPos = compareRsiInterventionRoi({
    qualityFloor: 0.85,
    plannedDeliveriesHorizon: 100,
    measurements: [
      {
        tier: "no_assist",
        tasksEvaluated: 50,
        qualifiedPassRate: 0.60,
        costs: { researchCost: 0, calibrationCost: 0, maintenanceCost: 0, replayCostPerRun: 0, runtimeCostPerRun: 1.0, humanReviewCostPerRun: 1.4, rsiTaxPerRun: 0 },
      },
      {
        tier: "bounded_short_note",
        tasksEvaluated: 50,
        qualifiedPassRate: 0.88,
        costs: { researchCost: 5, calibrationCost: 3, maintenanceCost: 2, replayCostPerRun: 0.05, runtimeCostPerRun: 1.05, humanReviewCostPerRun: 0.9, rsiTaxPerRun: 0.08 },
      },
      {
        tier: "restricted_executable_verifier",
        tasksEvaluated: 50,
        qualifiedPassRate: 0.95,
        costs: { researchCost: 15, calibrationCost: 10, maintenanceCost: 8, replayCostPerRun: 0.02, runtimeCostPerRun: 1.08, humanReviewCostPerRun: 0.35, rsiTaxPerRun: 0.05 },
      },
      {
        tier: "formal_rsi",
        tasksEvaluated: 50,
        qualifiedPassRate: 0.96,
        costs: { researchCost: 80, calibrationCost: 50, maintenanceCost: 40, replayCostPerRun: 0.45, runtimeCostPerRun: 1.15, humanReviewCostPerRun: 0.35, rsiTaxPerRun: 0.35 },
      },
    ],
  });
  const verRow = roiPos.rows.find((r) => r.tier === "restricted_executable_verifier")!;
  assert.equal(verRow.breakevenStatus, "positive_breakeven");
  assert.ok(verRow.breakevenDeliveries !== null && verRow.breakevenDeliveries > 0 && verRow.breakevenDeliveries < 20);
  assert.equal(roiPos.recommendedTier, "restricted_executable_verifier");
  assert.equal(roiPos.fallbackTriggered, false);

  // 5) Unified full-cost ROI Scenario B (s <= 0 when RSI tax & review erase savings -> explicit no_positive_breakeven & low-maintenance fallback!)
  const roiNeg = compareRsiInterventionRoi({
    qualityFloor: 0.85,
    plannedDeliveriesHorizon: 100,
    measurements: [
      {
        tier: "no_assist",
        tasksEvaluated: 50,
        qualifiedPassRate: 0.86,
        costs: { researchCost: 0, calibrationCost: 0, maintenanceCost: 0, replayCostPerRun: 0, runtimeCostPerRun: 1.0, humanReviewCostPerRun: 0.2, rsiTaxPerRun: 0 },
      },
      {
        tier: "bounded_short_note",
        tasksEvaluated: 50,
        qualifiedPassRate: 0.88,
        costs: { researchCost: 10, calibrationCost: 5, maintenanceCost: 5, replayCostPerRun: 0.05, runtimeCostPerRun: 1.15, humanReviewCostPerRun: 0.2, rsiTaxPerRun: 0.15 },
      },
      {
        tier: "restricted_executable_verifier",
        tasksEvaluated: 50,
        qualifiedPassRate: 0.89,
        costs: { researchCost: 30, calibrationCost: 20, maintenanceCost: 15, replayCostPerRun: 0.1, runtimeCostPerRun: 1.25, humanReviewCostPerRun: 0.2, rsiTaxPerRun: 0.15 },
      },
      {
        tier: "formal_rsi",
        tasksEvaluated: 50,
        qualifiedPassRate: 0.90,
        costs: { researchCost: 100, calibrationCost: 60, maintenanceCost: 50, replayCostPerRun: 0.5, runtimeCostPerRun: 1.35, humanReviewCostPerRun: 0.25, rsiTaxPerRun: 0.45 },
      },
    ],
  });
  const formalNeg = roiNeg.rows.find((r) => r.tier === "formal_rsi")!;
  assert.equal(formalNeg.breakevenStatus, "no_positive_breakeven");
  assert.equal(formalNeg.breakevenDeliveries, null);
  assert.ok((formalNeg.netSavingsPerQualifiedDeliveryS ?? 0) <= 0);
  assert.equal(roiNeg.fallbackTriggered, true);
  assert.equal(roiNeg.recommendedTier, "no_assist");

  // 6) Edge cases (Group 11):
  // (a) Inert rule A paired with essential rule B -> `a_inert_drop_a` (NEVER mislabeled `a_harmful_drop_a`!)
  const aInert = evaluateFourArmAblation({
    ruleA: { id: "rule-inert-A", label: "Inert A", maintenanceCost: 0.1 },
    ruleB: { id: "rule-essential-B", label: "Essential B", maintenanceCost: 0.1 },
    arms: {
      all: { tasks: 30, hardPassRate: 0.98, qualityScore: 0.90, costPerTask: 1.2 },
      a_only: { tasks: 30, hardPassRate: 0.70, qualityScore: 0.60, costPerTask: 1.1 },
      b_only: { tasks: 30, hardPassRate: 0.98, qualityScore: 0.90, costPerTask: 1.05 },
      none: { tasks: 30, hardPassRate: 0.70, qualityScore: 0.60, costPerTask: 1.0 },
    },
  });
  assert.equal(aInert.verdict, "a_inert_drop_a");
  assert.equal(aInert.interactionType, "inert");

  // (b) `no_assist` qualifiedPassRate === 0 (impossible baseline) -> qualifying intervention gets `positive_breakeven`!
  const roiZeroBase = compareRsiInterventionRoi({
    qualityFloor: 0.85,
    plannedDeliveriesHorizon: 50,
    measurements: [
      {
        tier: "no_assist",
        tasksEvaluated: 30,
        qualifiedPassRate: 0,
        costs: { researchCost: 0, calibrationCost: 0, maintenanceCost: 0, replayCostPerRun: 0, runtimeCostPerRun: 1.0, humanReviewCostPerRun: 1.0, rsiTaxPerRun: 0 },
      },
      {
        tier: "bounded_short_note",
        tasksEvaluated: 30,
        qualifiedPassRate: 0.90,
        costs: { researchCost: 10, calibrationCost: 5, maintenanceCost: 5, replayCostPerRun: 0.1, runtimeCostPerRun: 1.0, humanReviewCostPerRun: 0.5, rsiTaxPerRun: 0.1 },
      },
    ],
  });
  const noteRow = roiZeroBase.rows.find((r) => r.tier === "bounded_short_note")!;
  assert.equal(noteRow.breakevenStatus, "positive_breakeven");
  assert.equal(roiZeroBase.recommendedTier, "bounded_short_note");
  assert.equal(roiZeroBase.fallbackTriggered, false);

  // (c) Negative costs or out-of-range qualifiedPassRate throw RangeError!
  assert.throws(
    () =>
      compareRsiInterventionRoi({
        qualityFloor: 0.85,
        measurements: [
          {
            tier: "no_assist",
            tasksEvaluated: 10,
            qualifiedPassRate: 1.2,
            costs: { researchCost: 0, calibrationCost: 0, maintenanceCost: 0, replayCostPerRun: 0, runtimeCostPerRun: 1, humanReviewCostPerRun: 0, rsiTaxPerRun: 0 },
          },
        ],
      }),
    RangeError,
  );
  assert.throws(
    () =>
      compareRsiInterventionRoi({
        qualityFloor: 0.85,
        measurements: [
          {
            tier: "no_assist",
            tasksEvaluated: 10,
            qualifiedPassRate: 0.8,
            costs: { researchCost: -5, calibrationCost: 0, maintenanceCost: 0, replayCostPerRun: 0, runtimeCostPerRun: 1, humanReviewCostPerRun: 0, rsiTaxPerRun: 0 },
          },
        ],
      }),
    RangeError,
  );
});
