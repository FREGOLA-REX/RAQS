import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { frontendSources, sha256 } from "../web/buildIdentity.ts";
// The same local guard is imported by Ego's Node runner; no browser or live service is started here.
// @ts-expect-error The acceptance CLI is native ESM, intentionally outside the application TS graph.
import { assertCurrentBackend, assertCurrentSource, assertFrontendReview, assertLoadedAssets, assertSameTarget, assertSelectedRuntime, entryAssets, localOrigin } from "../scripts/frontend-target.mjs";

test("a manual frontend review cannot migrate across builds, backends, data roots or process starts", () => {
  const target = { origin: "http://127.0.0.1:8885", pid: 3, startedAt: "one start", runtimeProject: "frozen-r17", dataRoot: "qa-data", backendDigest: "published backend", backendMatches: false, backendChangedAfterStart: false };
  const build = { buildId: "ui-build", sourceDigest: "ui-source" };
  const review = { ...target, ...build, reason: "Actual UI/API compatibility against this published backend", evidence: "evidence/review.json" };
  assert.doesNotThrow(() => assertFrontendReview(target, build, review));
  for (const changed of [{ origin: "http://127.0.0.1:8875" }, { pid: 4 }, { startedAt: "another start" }, { runtimeProject: "frozen-r18" }, { dataRoot: "other data" }, { backendDigest: "another backend" }, { backendChangedAfterStart: true }]) assert.throws(() => assertFrontendReview({ ...target, ...changed }, build, review), /exact stable/);
  assert.throws(() => assertFrontendReview(target, { ...build, buildId: "next UI" }, review), /exact stable/);
  assert.throws(() => assertFrontendReview(target, { ...build, sourceDigest: "edited UI" }, review), /exact stable/);
  assert.throws(() => assertFrontendReview(target, build, { ...review, evidence: "" }), /exact stable/);
});

test("static publication needs the selected backend and its start evidence, even when the UI compiles", () => {
  const current = { runtimeProject: "selected-local-runtime", backendMatches: true, backendChangedAfterStart: false };
  assert.doesNotThrow(() => assertCurrentBackend(current));
  assert.throws(() => assertCurrentBackend({ ...current, backendMatches: false }), /backend differs/);
  assert.throws(() => assertCurrentBackend({ ...current, backendChangedAfterStart: true }), /edited after/);
  assert.throws(() => assertCurrentBackend({ ...current, backendChangedAfterStart: null }), /unverified/);
  assert.throws(() => assertCurrentBackend({ ...current, backendMatches: undefined }), /unverified/);
});

test("lazy preload links must belong to the same verified manifest and never replace the required entry", () => {
  const origin = "http://127.0.0.1:8873";
  const target = { origin, entryAssets: ["/assets/app.js", "/assets/app.css"], assets: [{ path: "/assets/app.js" }, { path: "/assets/app.css" }, { path: "/assets/chart.js" }] };
  assert.doesNotThrow(() => assertLoadedAssets(target, { origin, assets: [...target.entryAssets, origin + "/assets/chart.js"] }));
  assert.throws(() => assertLoadedAssets(target, { origin, assets: [...target.entryAssets, "/assets/old-chart.js"] }), /another entry/);
  assert.throws(() => assertLoadedAssets(target, { origin, assets: ["/assets/chart.js"] }), /another entry/);
  assert.throws(() => assertLoadedAssets(target, { origin, assets: [...target.entryAssets, "https://example.invalid/assets/chart.js"] }), /outside/);
});

test("a dirty source change with the same Git HEAD has its own frontend identity, including shared runtime imports", async () => {
  const root = await mkdtemp(join(tmpdir(), "raqs-ui-identity-"));
  try {
    await mkdir(join(root, "studio/web/src"), { recursive: true });
    await mkdir(join(root, "studio/src/shared"), { recursive: true });
    await writeFile(join(root, "studio/web/src/page.ts"), "original");
    await writeFile(join(root, "studio/src/shared/pages.ts"), "routes-v1");
    const first = frontendSources(root).digest;
    await writeFile(join(root, "studio/web/src/page.ts"), "edited without a commit");
    assert.notEqual(frontendSources(root).digest, first);
    const edited = frontendSources(root).digest;
    await writeFile(join(root, "studio/src/shared/pages.ts"), "routes-v2");
    assert.notEqual(frontendSources(root).digest, edited);
    await mkdir(join(root, "studio/src/agent"), { recursive: true });
    await writeFile(join(root, "studio/src/agent/activity.ts"), "original-activity-reader");
    const activity = frontendSources(root).digest;
    await writeFile(join(root, "studio/src/agent/activity.ts"), "changed-activity-reader");
    assert.notEqual(frontendSources(root).digest, activity, "the reused pure coordinator reader is part of the frontend source identity");
    await mkdir(join(root, "studio/web/dist"));
    const beforeDist = frontendSources(root).digest;
    await writeFile(join(root, "studio/web/dist/ui-build.json"), "generated evidence");
    assert.equal(frontendSources(root).digest, beforeDist, "generated metadata never hashes itself");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("an unchanged asset URL cannot hide changed bytes, process, data or origin", () => {
  const identity = (fields: Record<string, unknown>) => ({ fingerprint: sha256(JSON.stringify(fields)) });
  const original = { origin: "http://127.0.0.1:8871", pid: 1, dataRoot: "data-a", asset: "/assets/index.js", assetHash: "first" };
  for (const changed of [{ origin: "http://127.0.0.1:8792" }, { pid: 2 }, { dataRoot: "data-b" }, { assetHash: "different bytes, same name" }]) {
    assert.throws(() => assertSameTarget(identity(original), identity({ ...original, ...changed })), /invalidated/);
  }
  assert.doesNotThrow(() => assertSameTarget(identity(original), identity(original)));
});

test("a legacy build or another source is observation, never proof that a new fix is served", () => {
  assert.throws(() => assertCurrentSource({ sourceDigest: null }), /cannot verify/);
  assert.throws(() => assertCurrentSource({ sourceDigest: "older source", sourceMatches: false }), /differs/);
  assert.doesNotThrow(() => assertCurrentSource({ sourceDigest: "current", sourceMatches: true }));
  assert.throws(() => assertCurrentSource({ sourceDigest: "current", sourceMatches: true, runtimeProject: "runtime", backendMatches: false }), /backend differs/);
  assert.throws(() => assertCurrentSource({ sourceDigest: "current", sourceMatches: true, runtimeProject: "runtime", backendMatches: true, backendChangedAfterStart: true }), /edited after/);
  assert.throws(() => assertSelectedRuntime({ origin: "http://127.0.0.1:8873", runtimeProject: "runtime", dataRoot: "a" }, { origin: "http://127.0.0.1:8873", runtimeProject: "runtime", dataRoot: "b" }), /different runtime/);
});

test("entry discovery remains local and checks both script and stylesheet identities", () => {
  assert.equal(localOrigin("http://127.0.0.1:8871/strategies"), "http://127.0.0.1:8871");
  assert.throws(() => localOrigin("https://example.com"), /loopback/);
  assert.throws(() => localOrigin("http://name:secret@127.0.0.1:8871"), /loopback/);
  assert.deepEqual(entryAssets('<script type="module" src="/assets/app.js"></script><link rel="stylesheet" href="/assets/app.css">', "http://127.0.0.1:8871"), ["/assets/app.css", "/assets/app.js"]);
  assert.throws(() => entryAssets('<script src="https://example.com/app.js"></script>', "http://127.0.0.1:8871"), /outside/);
});
