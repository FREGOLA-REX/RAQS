// Text agents wrote for each other, shown to the user: the engine's ids become the names the user knows, or a plain
// word for what they are, and version hashes are left out; the agents' own text stays as it was written.

import assert from "node:assert/strict";
import { test } from "node:test";
import { readable } from "../web/src/ui/readable.ts";

const hash = "f712fbbccfbd515ddeacfd98fac7dd9b07f85d75222c48700c839fb627f87080";

test("a brief reads with names instead of ids and without version hashes", () => {
  const names = new Map([["res-1346fe3222473460a410", "sim-broker-report.md"], ["skill-desk-cost-convention", "Desk Cost Convention"]]);
  assert.equal(
    readable(`Review library report res-1346fe3222473460a410, revision ${hash}, titled sim-broker-report.md, with skill-desk-cost-convention@${hash}.`, names),
    'Review library report "sim-broker-report.md", titled sim-broker-report.md, with "Desk Cost Convention".',
  );
  assert.equal(readable("Compare study-d3987f278899f734edd3 with run-8edf1bd63986fabf43dd5c68."), "Compare a study with a run.", "an id with no name says what it is");
  assert.equal(readable("Momentum over 20 days; no ids here."), "Momentum over 20 days; no ids here.");
});

test("an ambiguous legacy id cannot establish a calculation kind and data notes use the known source name", () => {
  assert.equal(readable("Uses method-abcdef123456 and skill-abcdef123456."), "Uses a saved item and a skill.");
  assert.equal(readable("Refreshed data-abcdef123456", new Map([["data-abcdef123456", "SSE 50 · daily · to 2026-10-26"]])), 'Refreshed "SSE 50 · daily · to 2026-10-26"');
  assert.equal(readable("Refreshed data-abcdef123456"), "Refreshed a dataset");
});
