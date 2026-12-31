// Actual private host IPC; these operations are never mounted as agent tools (§88).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { startEngine, type Fixture } from "./support.ts";

let fixture: Fixture;
before(async () => { fixture = await startEngine(); });
after(async () => { await fixture.close(); });

test("the host model ledger enforces request/campaign scope across IPC and preserves unknown costs", async () => {
  const engine = fixture.engine.client;
  const call = { call_id: "ipc-first", request_root: "request-one", campaign: "campaign-ipc", conversation: "10", node: "research-assistant", purpose: "main", provider: "controlled", model: "controlled" };
  const limits = { campaign: { tokens: 100 } };
  await engine.admitModelCall(call, limits);
  await engine.settleModelCall({ call_id: call.call_id, reported_tokens: 120, receipt: "controlled-reported-tokens" });
  await assert.rejects(engine.admitModelCall({ ...call, call_id: "ipc-second", request_root: "request-two" }, limits), /budget_exhausted/);
  const totals = await engine.modelBudgetStatus("request-one");
  assert.equal(totals.reported_tokens, 120);
  assert.equal(totals.charged_usd_micros, null);
  assert.equal(totals.unknown_charge_calls, 1);
  assert.equal((await engine.modelBudgetStatus("request-two")).calls, 0);
});
