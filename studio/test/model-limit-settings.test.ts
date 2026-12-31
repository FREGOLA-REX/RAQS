// Persisted allowance policy is explicit and cannot silently disappear on a malformed settings file (§88).
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Settings, checkModelLimits } from "../src/settings.ts";

const model = { provider: "faux", modelId: "faux-1", thinking: "off" as const };

test("limits persist with model roles, return defensive copies and reject misspelled or invalid amounts", async () => {
  const root = await mkdtemp(join(tmpdir(), "raqs-model-limits-"));
  try {
    const path = join(root, "settings.json");
    const settings = new Settings(path, { model });
    assert.deepEqual(settings.modelLimits, {});
    settings.setModelLimits({ request: { tokens: 100 }, day: { usd_micros: 2000000 } });
    settings.setModel({ ...model, modelId: "faux-2" });
    const reread = new Settings(path, { model });
    assert.deepEqual(reread.modelLimits, { request: { tokens: 100 }, day: { usd_micros: 2000000 } });
    const copy = reread.modelLimits;
    copy.request!.tokens = 999999;
    assert.equal(reread.modelLimits.request!.tokens, 100);
    for (const invalid of [{ daily: { tokens: 1 } }, { request: { tokens: -1 } }, { day: { usd_micros: 0.5 } }, { request: { tokens: true } }, { request: { unknown: 2 } }, null, []]) assert.throws(() => checkModelLimits(invalid));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("malformed stored limits stop admission while unrelated bad model fields cannot hide a valid cap", async () => {
  const root = await mkdtemp(join(tmpdir(), "raqs-model-limits-"));
  try {
    const path = join(root, "settings.json");
    await writeFile(path, '{"model_limits":');
    assert.throws(() => new Settings(path, { model }).modelLimits, /budget_configuration/);
    await writeFile(path, JSON.stringify({ model, model_limits: { request: { tokens: "100" } } }));
    assert.throws(() => new Settings(path, { model }).modelLimits, /budget_configuration/);
    await writeFile(path, JSON.stringify({ model: { invalid: true }, model_limits: { request: { tokens: 100 } } }));
    assert.equal(new Settings(path, { model }).modelLimits.request!.tokens, 100);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a failed allowance save does not raise the in-memory cap", async () => {
  const root = await mkdtemp(join(tmpdir(), "raqs-model-limits-"));
  try {
    const path = join(root, "settings.json");
    const settings = new Settings(path, { model });
    settings.setModelLimits({ request: { tokens: 100 } });
    await rename(path, join(root, "previous-settings.json"));
    await mkdir(path);
    assert.throws(() => settings.setModelLimits({ request: { tokens: 10000 } }));
    assert.equal(settings.modelLimits.request!.tokens, 100);
    assert.equal(JSON.parse(await readFile(join(root, "previous-settings.json"), "utf8")).model_limits.request.tokens, 100);
  } finally { await rm(root, { recursive: true, force: true }); }
});
