// Running time: wall-clock time less the time the Studio was down, kept across restarts in the root.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RunningClock } from "../src/clock.ts";

test("a new root's running time is wall-clock time", () => {
  const clock = RunningClock.open(join(mkdtempSync(join(tmpdir(), "clock-")), "running-clock.json"));
  try {
    assert.ok(Math.abs(clock.now() - Date.now()) < 50);
    assert.equal(clock.wallAt(1_000), 1_000);
  } finally {
    clock.close();
  }
});

test("reopening adds the time since the Studio was last alive to the time it was down before", () => {
  const path = join(mkdtempSync(join(tmpdir(), "clock-")), "running-clock.json");
  writeFileSync(path, JSON.stringify({ offline: 5_000, alive: Date.now() - 120_000 }));
  const clock = RunningClock.open(path);
  try {
    const offline = Date.now() - clock.now();
    assert.ok(offline >= 125_000 && offline < 125_500, `offline ${offline}`);
    assert.equal(clock.wallAt(0), offline);
    assert.ok(Math.abs(JSON.parse(readFileSync(path, "utf8")).alive - Date.now()) < 1_000, "it records that it is alive at once");
  } finally {
    clock.close();
  }
  const saved = JSON.parse(readFileSync(path, "utf8")) as { offline: number };
  const reopened = RunningClock.open(path);
  try {
    assert.ok(Date.now() - reopened.now() - saved.offline < 500, "an immediate restart adds almost nothing");
  } finally {
    reopened.close();
  }
});

test("an unreadable clock counts no earlier downtime", () => {
  const path = join(mkdtempSync(join(tmpdir(), "clock-")), "running-clock.json");
  writeFileSync(path, "not json");
  const clock = RunningClock.open(path);
  try {
    assert.ok(Math.abs(clock.now() - Date.now()) < 50);
  } finally {
    clock.close();
  }
});
