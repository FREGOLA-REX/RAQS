// Capability coverage follows the same scheduled assessment, study and approval chain (§77).
import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { coverageReady, createdFor, independentSources, CuratorDoc, CHECK_MS, type Signal } from "../src/learning/curator.ts";
import { recordLoss, call, calls, openStudio, say, scriptedModels, startEngine, UniqueResourceInventory } from "./support.ts";

const COVERAGE_INVENTORY = new UniqueResourceInventory();

const NEED = "CUSIP9 checksum validation";
const signals = (rows: [string, string[]][]) => rows.map(([conversation, misses]) => ({ conversation, misses }) as Signal);

test("coverage admission requires five live distinct facts and two user conversations", () => {
  const live = new Set(["a", "b", "c", "d", "e"]);
  assert.equal(coverageReady(signals([["1", ["a", "b", "c", "d", "e"]]]), live), false);
  assert.equal(coverageReady(signals([["1", ["a", "b", "c"]], ["2", ["c", "d"]]]), live), false);
  assert.equal(coverageReady(signals([["1", ["a", "b", "c"]], ["2", ["d", "e"]]]), live), true);
  assert.equal(coverageReady(signals([["1", ["a", "b", "c"]], ["2", ["d", "expired"]]]), live), false);
});

test("pooling evidence reuses one identity per mechanism/family and retains the owners' singleton ids", () => {
  const source = (index: number, mechanism = "m-one") => ({ mechanism, bind: { created: [`skill-${index}`, `memory-${index}`, `agent-${index}`, "usercard", "playbook-research-assistant"] } }) as Signal;
  const pooled = createdFor([source(1), source(2), source(3), source(4)], []);
  assert.deepEqual(pooled, ["skill-1", "memory-1", "agent-1", "usercard", "playbook-research-assistant"]);
  const joint = createdFor([source(1), source(2, "m-two")], ["usercard"]);
  assert.deepEqual(joint, ["skill-1", "memory-1", "agent-1", "playbook-research-assistant", "skill-2", "memory-2"]);
});

test("ordinary and coverage evidence from one root are one source with its lookup facts retained", () => {
  const ordinary = { root: "1/request-a", key: "normalized-a", capture: "ordinary-a" } as Signal;
  const covered = { ...ordinary, key: ordinary.root, capture: "coverage-a", misses: ["fact-a"] } as Signal;
  const independent = { root: "2/request-b", key: "normalized-b", capture: "ordinary-b" } as Signal;
  const repeated = { root: "2/request-c", key: "normalized-b", capture: "ordinary-c" } as Signal;
  const chosen = independentSources([ordinary, independent, covered, repeated]);
  assert.deepEqual(chosen.map((signal) => signal.root), [ordinary.root, independent.root]);
  assert.equal(chosen[0]!.capture, covered.capture, "the study and its replay read the source that owns the lookup evidence");
  assert.deepEqual(chosen[0]!.misses, ["fact-a"]);
});

async function checkCoverage(mode: "on" | "off" | "shadow", overlap: "none" | "adopted" | "related" | "waiting" | "declined" = "none", twoRoots = false, noNeed = false) {
  const fixture = await startEngine();
  COVERAGE_INVENTORY.register({
    testId: `coverage:${mode}:${overlap}:${twoRoots}:${noNeed}`,
    rootDir: fixture.root,
    portOrSock: fixture.engine.client.socketPath,
    sqlitePath: join(fixture.root, "research.sqlite"),
    enginePid: fixture.engine.pid ?? 0,
  });
  const assessments: string[] = [];
  const briefs: string[] = [];
  const errors: string[] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    if (last.role === "toolResult" && last.isError) errors.push(`${last.toolName}: ${text}`);
    const system = messages.filter((message) => message.role === "system").flatMap((message) => [typeof message.content === "string" ? message.content : "", ...Object.values(message.sections ?? {})]).join("\n");
    if (system.includes("You assess capability coverage")) {
      assessments.push(text);
      const rows = JSON.parse(text).observations;
      if (noNeed) return call("record_needs", { reasons: "The lookups alone do not establish an unmet reusable workflow need.", needs: [] });
      return call("record_needs", { reasons: "The repeated requested capability was not available to these callers; research can inspect the cause without assuming an asset is absent.", needs: [{ observations: rows.map((row: { index: number }) => row.index), node: rows[0].node, need: NEED, why: "Repeated security-identifier checks had no reusable skill available to the caller." }] });
    }
    if (system.includes("Say whether the message is feedback")) return call("record_feedback", { feedback: "none" });
    if (system.includes("You evaluate the loss of one request")) return recordLoss({ defects: [], evidence: "model", went_well: true, reasons: "The lookup was reported honestly.", focus: "", usage: [] });
    if (system.includes("You tidy learning's ledger")) return call("record_merges", { merges: [] });
    if (system.includes("You run one learning study")) {
      briefs.push(system);
      if (last.role === "user") return call("learning_diagnose", { findings: [{ hypothesis: "Lookup facts require further diagnosis before changing an asset.", owner: "execution", asset_ids: [], status: "unresolved", intervention: "none", support_refs: [/art-[0-9a-f]{24}/.exec(system)![0]], next_check: "Inspect the installed overlap and mounting." }], unexplained: [...new Set([...system.matchAll(/\\?"id\\?": ?\\?"(d\d+)\\?"/g)].map((match) => match[1]!))] });
      if (last.role === "toolResult" && last.toolName === "learning_diagnose") return call("study_finish", { summary: "No justified asset change yet.", evidence: [JSON.parse(text).artifact_id], report: { verdict: "More diagnosis is needed before proposing a change.", findings: ["Lookup misses alone do not establish which asset should change."], limitations: ["This test checks admission and evidence, not adoption or effect."], next_steps: [] } });
      return say("No change proposed.");
    }
    if (last.role === "user" && text.startsWith("Need reusable")) {
      if (twoRoots) return text.includes("import 1.") ? calls(["skill_search", { query: "CUSIP9" }], ["skill_search", { query: "CUSIP9 checksum" }], ["skill_search", { query: "CUSIP9 validator" }]) : calls(["skill_search", { query: "CUSIP9" }], ["skill_search", { query: "CUSIP9 checksum" }]);
      return call("skill_search", { query: "CUSIP9" });
    }
    return say("No mounted CUSIP9 skill was found. No identifiers have been validated.");
  });
  let studio = await openStudio(fixture, models, "coverage", { switches: { group_learning: mode } });
  try {
    const a = await studio.conversations.create("CUSIP imports A", { autoTitle: false });
    const b = await studio.conversations.create("CUSIP imports B", { autoTitle: false });
    for (let index = 0; index < (twoRoots ? 2 : 5); index++) {
      await studio.conversations.send(index % 2 ? b.id : a.id, `Need reusable CUSIP9 validation for security identifiers in portfolio import ${index + 1}. Search mounted skills.`);
      await studio.harness.waitForIdle(BG);
    }
    await studio.extensions.facts.flush();
    assert.equal((await studio.engine.workMisses()).misses.length, 5);
    assert.equal(Object.keys((await studio.harness.snapshot(CuratorDoc, BG))?.legs ?? {}).length, 0, "a lookup never launches learning");
    if (overlap !== "none") {
      const p = await studio.engine.proposeBuild({ build_id: "build-coverage-fixture", asset_id: "skill-cusip9", asset: { kind: "skill", name: overlap === "related" ? "CUSIP9 identifier format" : NEED, scope: overlap === "related" ? "Portfolio security identifiers: canonical syntax and integrity checks" : NEED, content: { instructions: "Validate CUSIP9 check digits before importing portfolio security identifiers; report invalid identifiers without silently repairing them." } }, record: { fixture: true }, rationale: "Known overlap for the admission test", parent_version: null });
      if (overlap !== "waiting") await studio.engine.decideProposal(p.proposal_id, await studio.engine.reviewProposal(p.proposal_id, { reviewer: "test setup", passed: true, findings: [{ checked: "fixture" }] }), overlap === "adopted" || overlap === "related", [], overlap === "declined" ? "Do not offer this capability again." : "");
      if (overlap === "related") assert.equal((await studio.engine.similarAssets("skill", NEED, NEED)).length, 0, "capability discovery must not require duplicate wording");
    }
    await delay(100);
    for (let index = 0; index < 7; index++) await studio.curator.checkOnce();
    await studio.harness.commit(async (tx) => { (await tx.doc(CuratorDoc)).check = { at: Date.now() - CHECK_MS, queue: [] }; }, BG);
    for (let index = 0; index < 4; index++) await studio.curator.checkOnce();
    let state = (await studio.harness.snapshot(CuratorDoc, BG))!;
    const studies = Object.keys(state.legs ?? {});
    if (mode !== "on" || overlap === "waiting" || overlap === "declined" || noNeed) {
      assert.equal(studies.length, 0, "off/shadow or existing waiting/declined coverage launches no study");
      if (mode === "off") assert.equal(assessments.length, 0);
      else assert.ok(assessments.length > 0);
      if (noNeed) {
        assert.match(state.missCheck?.assessment?.reasons ?? "", /do not establish/);
        assert.equal(state.missCheck?.seen.length, 5);
      }
      return;
    }
    assert.equal(studies.length, 1);
    const study = studies[0]!;
    const leg = state.legs![study]!;
    assert.equal(leg.roots.length, twoRoots ? 2 : 4);
    assert.equal(Boolean(leg.held), !twoRoots);
    const refs = await studio.curator.legOf(study);
    assert.equal(refs?.read.length, twoRoots ? 2 : 4);
    for (const ref of refs!.read) assert.ok((await studio.engine.experience(ref)).transcript.lookup_misses, "the actual leg's capture retains its own lookup evidence");
    const request = (await studio.engine.brief(study)).request as { asset_ids: string[] };
    if (overlap === "adopted" || overlap === "related") assert.ok(request.asset_ids.some((ref) => ref.split("@")[0] === "skill-cusip9"), "existing overlap or retrieval-related capability is bound before any new asset decision");
    assert.ok(Object.values(state.judged).every((item) => !item.study), "coverage does not rewrite an ordinary request's loss history");
    for (let tries = 0; tries < 400 && (await studio.engine.study(study)).state !== "completed"; tries++) await delay(25);
    assert.equal((await studio.engine.study(study)).state, "completed", JSON.stringify({ purpose: "the ordinary diagnosis/finish path runs on the captured evidence", learning_calls: briefs.length, errors }));
    assert.ok(briefs.length > 0);
    await studio.curator.checkOnce();
    await studio.close();
    studio = await openStudio(fixture, models, "coverage", { resume: false, switches: { group_learning: mode } });
    await studio.harness.commit(async (tx) => { const doc = await tx.doc(CuratorDoc); doc.check = { at: Date.now() - CHECK_MS, queue: [] }; if (doc.missCheck) doc.missCheck.at = 0; }, BG);
    for (let index = 0; index < 4; index++) await studio.curator.checkOnce();
    state = (await studio.harness.snapshot(CuratorDoc, BG))!;
    assert.equal(Object.keys(state.legs ?? {}).length, 1, "restart cannot offer a second study from consumed fact keys");
    assert.equal((await studio.curator.legOf(study))?.read.length, twoRoots ? 2 : 4);
  } finally { await studio.close(); await fixture.close(); }
}

// Each coverage scenario owns an isolated startEngine() root, SQLite DB, UDS socket, and PID (verified via COVERAGE_INVENTORY, v1.2 §2.4).
describe("coverage end-to-end scenarios", { concurrency: 4 }, () => {
  test("daily coverage uses the existing learning chain and owns its captures across restart", () => checkCoverage("on"));
  test("five observations in exactly two requests qualify without inventing a holdout", () => checkCoverage("on", "none", true));
  test("installed overlap is bound for diagnosis rather than presumed absent", () => checkCoverage("on", "adopted"));
  test("the daily study binds retrieval-related assets that are below the duplicate threshold", () => checkCoverage("on", "related"));
  test("a waiting overlap is not duplicated", () => checkCoverage("on", "waiting"));
  test("a declined overlap is not re-offered", () => checkCoverage("on", "declined"));
  test("group-learning off records no coverage research", () => checkCoverage("off"));
  test("group-learning shadow assesses coverage without launching work", () => checkCoverage("shadow"));
  test("the daily assessor may reject research above threshold and retains its reason", () => checkCoverage("on", "none", false, true));
});
