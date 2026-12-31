// What an agent is told it can do (candidate finding 91): a capability another granted one includes is not said, so its
// limits never contradict the wider grant.

import assert from "node:assert/strict";
import { test } from "node:test";
import { capabilityLine, capped } from "../src/agents/roster.ts";

test("a read-only capability beside the full one is not said, so its limits never contradict a grant to fetch", () => {
  const lead = capabilityLine(["delegate", "read_research", "research"]);
  assert.doesNotMatch(lead, /no market-data downloads/);
  assert.match(lead, /^start work units, studies among them, and coordinate their reports; fetch and read data/);
  assert.match(capabilityLine(["read_research"]), /work with their recorded figures; no market-data downloads, new runs or evaluations, or asset changes/, "alone, its limits stand, and they are the engine's work, not arithmetic");
  // Reading the web is its own grant beside read-only research, and research includes it (Q-01).
  assert.match(capabilityLine(["read_research", "web"]), /no market-data downloads.*; search the web and read public pages/);
  assert.doesNotMatch(capabilityLine(["research", "web"]), /search the web and read public pages and online PDFs, each/);
  assert.doesNotMatch(capabilityLine(["read_files", "files"]), /without writing/);
  assert.equal(capabilityLine([]), "reason, plan and answer; no platform tools beyond planning");
});

test("a plugin agent's capabilities under its caller go by what each includes, not by name (§209)", () => {
  assert.deepEqual(capped(["read_files", "read_research"], ["research", "delegate"]), ["read_research"], "research includes reading research; reading files is not the caller's");
  assert.deepEqual(capped(["files", "web"], ["read_files", "read_research"]), ["read_files"], "writing comes down to reading under a reader; the web is not the caller's");
  assert.deepEqual(capped(["research"], ["read_research"]), ["read_research"], "full research comes down to reading it");
  assert.deepEqual(capped(["files", "delegate"], ["files", "delegate", "research"]), ["files", "delegate"]);
  assert.deepEqual(capped(["read_research"], undefined), ["read_research"], "the Research Assistant may do everything");
  assert.deepEqual(capped(["delegate"], ["read_research"]), []);
});
