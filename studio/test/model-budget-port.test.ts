// A real Models port and real host ledger: a refused admission must never reach the provider (§88).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { installModelBudgets, ModelScopeError, modelBudgetDay, modelBudgetFailure, releaseModelBudgets, reportedTokens, withModelBudgetScope } from "../src/models/budgets.ts";
import { startEngine, scriptedModels, type Fixture } from "./support.ts";

let fixture: Fixture;
before(async () => { fixture = await startEngine(); });
after(async () => { await fixture.close(); });

const site = (request: string) => ({ request_root: request, conversation: "10", node: "research-assistant", purpose: "controlled-test" });
const context = { messages: [{ role: "user" as const, content: "Read this controlled source.", timestamp: 0 }] };

test("execution authority is refused before metering or dispatch and retains its host marker", async () => {
  let invoked = 0, metered = 0;
  const models = scriptedModels(() => { invoked++; return fauxAssistantMessage([fauxText("Unused.")]); });
  installModelBudgets(models, { engine: fixture.engine.client, limits: () => ({}),
    resolveScope: async () => { throw new ModelScopeError("The stored child is outside its frozen study scope"); },
    meter: () => { metered++; return undefined; } });
  const result = await withModelBudgetScope(models, site("port-invalid-scope")).completeSimple(models.getModel("faux", "faux-1")!, context);
  assert.equal(result.rawStopReason, "raqs_model_scope");
  assert.equal(modelBudgetFailure(result)?.code, "model_scope_invalid");
  assert.equal(invoked, 0);
  assert.equal(metered, 0);
});

test("workspace budget days agree with the admitted Asia/Shanghai boundary", () => {
  assert.equal(modelBudgetDay(Date.parse("2026-10-27T15:59:59Z")), "2026-10-27");
  assert.equal(modelBudgetDay(Date.parse("2026-10-27T16:00:00Z")), "2026-10-28");
});

test("reported spend is distinct from context-size tokens and reasoning is not counted twice", () => {
  const reply = fauxAssistantMessage([fauxText("Controlled reply.")]);
  reply.usage = { input: 3, output: 2, cacheRead: 4, cacheWrite: 0, reasoning: 1, totalTokens: 99999, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  assert.equal(reportedTokens(reply), 9);
  assert.equal(reportedTokens({ ...reply, usage: { ...reply.usage, input: -1 } }), null);
  assert.equal(reportedTokens({ ...reply, usage: { ...reply.usage, input: 0, output: 0, cacheRead: 0 } }), null);
});

test("complete and streamed replies settle before the next call, and an exhausted request makes no second provider call", async () => {
  let invoked = 0;
  const models = scriptedModels(() => { invoked++; return fauxAssistantMessage([fauxText("A controlled factual reply.")]); });
  installModelBudgets(models, { engine: fixture.engine.client, limits: () => ({ request: { tokens: 1 } }) });
  const scoped = withModelBudgetScope(models, site("port-token"));
  const model = models.getModel("faux", "faux-1")!;
  const first = await scoped.completeSimple(model, context);
  assert.equal(first.stopReason, "stop");
  const second = await scoped.streamSimple(model, context).result();
  assert.equal(second.stopReason, "error");
  assert.match(second.errorMessage ?? "", /budget_exhausted/);
  assert.equal(invoked, 1);
  assert.equal((await fixture.engine.client.modelBudgetStatus("port-token")).charged_usd_micros, null, "placeholder zero is not an invoice");
});

test("a dollar cap without a certified meter and a call without host scope both stop before provider dispatch", async () => {
  let invoked = 0;
  const models = scriptedModels(() => { invoked++; return fauxAssistantMessage([fauxText("Unused.")]); });
  installModelBudgets(models, { engine: fixture.engine.client, limits: () => ({ day: { usd_micros: 100 } }) });
  const model = models.getModel("faux", "faux-1")!;
  const unknown = await withModelBudgetScope(models, site("port-dollars")).completeSimple(model, context);
  assert.match(unknown.errorMessage ?? "", /budget_meter_unavailable/);
  const unowned = await models.completeSimple(model, context);
  assert.match(unowned.errorMessage ?? "", /budget_scope_missing/);
  assert.equal(invoked, 0);
});

test("a certified transport reserves before concurrent dispatch and releases only unused charge room", async () => {
  let invoked = 0;
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const models = scriptedModels(async () => { invoked++; await hold; return fauxAssistantMessage([fauxText("Controlled metered response.")]); });
  installModelBudgets(models, { engine: fixture.engine.client, limits: () => ({ request: { usd_micros: 100 } }),
    meter: () => ({ maximumUsdMicros: 60, basis: "controlled-synchronous-price-v1", charge: () => 40 }) });
  const scoped = withModelBudgetScope(models, site("port-certified"));
  const model = models.getModel("faux", "faux-1")!;
  const first = scoped.completeSimple(model, context);
  for (let turn = 0; turn < 100 && !invoked; turn++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(invoked, 1);
  const denied = await scoped.completeSimple(model, context);
  assert.match(denied.errorMessage ?? "", /budget_exhausted/);
  assert.equal(invoked, 1, "the reservation refuses the second provider dispatch");
  release();
  assert.equal((await first).stopReason, "stop");
  assert.equal((await scoped.completeSimple(model, context)).stopReason, "stop", "40 charged plus60 reserved fits exactly");
  const totals = await fixture.engine.client.modelBudgetStatus("port-certified");
  assert.equal(totals.charged_usd_micros, 80);
  assert.equal(totals.reserved_usd_micros, 0);
});

test("an interrupted certified response retains its unknown charge and cannot silently refund a second call", async () => {
  let invoked = 0;
  const models = scriptedModels(() => { invoked++; throw new Error("Controlled transport interrupted after dispatch"); });
  installModelBudgets(models, { engine: fixture.engine.client, limits: () => ({ request: { usd_micros: 100 } }),
    meter: () => ({ maximumUsdMicros: 60, basis: "controlled-interrupted-price-v1", charge: () => null }) });
  const scoped = withModelBudgetScope(models, site("port-interrupted"));
  const model = models.getModel("faux", "faux-1")!;
  await scoped.completeSimple(model, context);
  const second = await scoped.completeSimple(model, context);
  assert.match(second.errorMessage ?? "", /budget_exhausted/);
  assert.equal(invoked, 1);
  const totals = await fixture.engine.client.modelBudgetStatus("port-interrupted");
  assert.equal(totals.charged_usd_micros, null);
  assert.equal(totals.reserved_usd_micros, 60);
});


test("a released runtime refuses late calls, and its old scoped handle cannot spend a new runtime's allowance", async () => {
  let invoked = 0;
  const models = scriptedModels(() => { invoked++; return fauxAssistantMessage([fauxText("Controlled response.")]); });
  const model = models.getModel("faux", "faux-1")!;
  installModelBudgets(models, { engine: fixture.engine.client, limits: () => ({}) });
  const old = withModelBudgetScope(models, site("closed-owner"));
  releaseModelBudgets(models);
  assert.match((await old.completeSimple(model, context)).errorMessage ?? "", /budget_owner_closed/);
  assert.match((await models.completeSimple(model, context)).errorMessage ?? "", /budget_owner_closed/);
  installModelBudgets(models, { engine: fixture.engine.client, limits: () => ({}) });
  assert.match((await old.completeSimple(model, context)).errorMessage ?? "", /budget_owner_closed/);
  assert.equal(invoked, 0);
  assert.equal((await withModelBudgetScope(models, site("new-owner")).completeSimple(model, context)).stopReason, "stop");
  assert.equal(invoked, 1);
});

test("unused deferred retrieval cannot bypass the active dispatch ledger", async () => {
  let invoked = 0;
  const models = scriptedModels(() => fauxAssistantMessage([fauxText("Controlled response.")]));
  const model = models.getModel("faux", "faux-1")!;
  models.streamDeferred = () => { invoked++; return models.streamSimple(model, context); };
  installModelBudgets(models, { engine: fixture.engine.client, limits: () => ({}) });
  const result = await models.fetchDeferred(model, { id: "controlled-retained-handle" } as never);
  assert.equal(invoked, 0);
  assert.match(result.errorMessage ?? "", /budget_unsupported_transport/);
});


test("an observational complete wrapper installed before the budget port still delegates through admission", async () => {
  let invoked = 0, observed = 0;
  const models = scriptedModels(() => { invoked++; return fauxAssistantMessage([fauxText("Unused.")]); });
  const complete = models.completeSimple.bind(models);
  models.completeSimple = async (model, request, options) => { const reply = await complete(model, request, options); observed++; return reply; };
  installModelBudgets(models, { engine: fixture.engine.client, limits: () => ({ request: { tokens: 0 } }) });
  const model = models.getModel("faux", "faux-1")!;
  const result = await withModelBudgetScope(models, site("observed-wrapper")).completeSimple(model, context);
  assert.match(result.errorMessage ?? "", /budget_exhausted/);
  assert.equal(invoked, 0);
  assert.equal(observed, 1);
});
