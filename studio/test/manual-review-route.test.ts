// The actual user-facing route must carry host authority to the one metered model port.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Studio } from "../src/studio.ts";
import type { JsonObject } from "../src/engine/client.ts";
import { startGateway } from "../src/http/server.ts";
import { call, openStudio, proposeBuild, scriptedModels, startEngine } from "./support.ts";

test("an explicit manual review reaches the provider through an owned admission and records the exact candidate", async () => {
  const fixture = await startEngine(); let invoked = 0, reasoning: unknown;
  const models = scriptedModels(() => {
    invoked++;
    return call("record_review", { passed: true, findings: [{ aspect: "controlled contract", verdict: "observed", reasons: "Scripted receipt tests routing and identity, not professional review quality." }] });
  });
  const complete = models.completeSimple.bind(models);
  models.completeSimple = async (model, context, options) => { reasoning = options?.reasoning; return complete(model, context, options); };
  const studio = await openStudio(fixture, models, "manual-review-origin", { switches: { "model.review": "faux/faux-1:low" } });
  const gateway = await startGateway(studio, { port: 0 });
  try {
    const proposed = await proposeBuild(studio.engine, {
      build_id: "build-manual-review-origin", asset_id: "manual-review-origin",
      asset: { kind: "skill", name: "Controlled reader", scope: "Controlled schema review fixture", content: { instructions: "Read supplied table headers and state unresolved input fields." } },
      record: { note: "Host-controlled import fixture" }, rationale: "Exercise explicit review ownership", parent_version: null,
    });
    const item = (await studio.engine.proposals("draft")).find(item => item.id === proposed.proposal_id)!;
    const before = await studio.engine.modelBudgetStatus();
    const response = await fetch(`http://127.0.0.1:${gateway.port}/api/proposals/${item.id}/review`, {
      method: "POST", headers: { "content-type": "application/json", "x-raqs-token": gateway.token }, body: "{}",
    });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(invoked, 1);
    assert.equal(reasoning, "low", "the explicit route consumes the already-configured review node");
    assert.equal((await studio.engine.modelBudgetStatus()).calls, before.calls + 1);
    const checked = (await studio.engine.proposals("draft")).find(candidate => candidate.id === item.id)!;
    assert.equal(checked.candidate_version, item.candidate_version);
    assert.equal(checked.reviews.length, 1); assert.equal(checked.reviews[0]!.artifact_id, body.review);
    assert.equal(checked.revision?.running ?? false, false, "manual review does not start an unsolicited revision");
  } finally { await gateway.close(); await studio.close(); await fixture.close(); }
});

async function imported(studio: Studio, name: string) {
  const result = await proposeBuild(studio.engine, {
    build_id: `build-${name}`, asset_id: name,
    asset: { kind: "skill", name, scope: "Controlled review ownership", content: { instructions: "Read requested original fields and state unresolved inputs." } },
    record: { note: "Controlled route fixture" }, rationale: "Verify transport ownership", parent_version: null,
  });
  return (await studio.engine.proposals("draft")).find(item => item.id === result.proposal_id)!;
}

async function entered(promise: Promise<void>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { await Promise.race([promise, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("review provider was not reached")), 5000); })]); }
  finally { clearTimeout(timer); }
}

test("simultaneous manual reviews join the same candidate and create one receipt", async () => {
  const fixture = await startEngine(), began = Promise.withResolvers<void>(), held = Promise.withResolvers<ReturnType<typeof call>>(); let invoked = 0;
  const studio = await openStudio(fixture, scriptedModels(() => { invoked++; began.resolve(); return held.promise; }), "manual-review-join");
  const gateway = await startGateway(studio, { port: 0 });
  try {
    const item = await imported(studio, "manual-review-join"), before = await studio.engine.modelBudgetStatus();
    const send = () => fetch(`http://127.0.0.1:${gateway.port}/api/proposals/${item.id}/review`, { method: "POST", headers: { "x-raqs-token": gateway.token } });
    const first = send(), second = send(); await entered(began.promise); await delay(10); assert.equal(invoked, 1);
    held.resolve(call("record_review", { passed: false, findings: [{ aspect: "controlled", verdict: "not accepted", reasons: "A controlled negative receipt; no professional verdict is inferred." }] }));
    const replies = await Promise.all([first, second]); assert.deepEqual(replies.map(reply => reply.status), [200, 200]);
    const bodies = await Promise.all(replies.map(reply => reply.json())); assert.equal(bodies[0].review, bodies[1].review);
    assert.equal((await studio.engine.modelBudgetStatus()).calls, before.calls + 1);
    const checked = (await studio.engine.proposals("draft")).find(candidate => candidate.id === item.id)!;
    assert.equal(checked.reviews.length, 1); assert.equal(checked.revision?.running ?? false, false);
  } finally { held.resolve(call("record_review", { passed: false, findings: [] })); await gateway.close(); await studio.close(); await fixture.close(); }
});

test("the serving runtime cancels an active manual review while draining HTTP and records no negative review", async () => {
  const fixture = await startEngine(), began = Promise.withResolvers<void>(), held = Promise.withResolvers<ReturnType<typeof call>>(); let aborted = false, closed = false;
  const studio = await openStudio(fixture, scriptedModels(({ signal }) => {
    signal?.addEventListener("abort", () => { aborted = true; held.resolve(call("record_review", { passed: false, findings: [] })); }, { once: true });
    began.resolve(); return held.promise;
  }), "manual-review-close");
  const gateway = await startGateway(studio, { port: 0 });
  try {
    const item = await imported(studio, "manual-review-close");
    const response = fetch(`http://127.0.0.1:${gateway.port}/api/proposals/${item.id}/review`, { method: "POST", headers: { "x-raqs-token": gateway.token } })
      .then(reply => ({ status: reply.status }), error => ({ error }));
    await entered(began.promise);
    // This is the actual entrypoint order. Gateway.close disconnects clients before Studio joins model owners.
    await gateway.close(); await studio.close(); closed = true;
    assert.equal(aborted, true); const observed = await response;
    assert.ok("error" in observed || observed.status >= 400);
    assert.equal((await studio.engine.proposals("draft")).find(candidate => candidate.id === item.id)!.reviews.length, 0);
    assert.equal((await studio.engine.modelBudgetStatus()).calls, 1);
  } finally { held.resolve(call("record_review", { passed: false, findings: [] })); if (!closed) { await gateway.close(); await studio.close(); } await fixture.close(); }
});

test("a known engine-only learning source can be reviewed without inventing a native conversation", async () => {
  const fixture = await startEngine(); let invoked = 0;
  const studio = await openStudio(fixture, scriptedModels(() => { invoked++; return call("record_review", { passed: true, findings: [{ aspect: "controlled", verdict: "observed", reasons: "Controlled origin and receipt validation only." }] }); }), "manual-offline-source");
  const gateway = await startGateway(studio, { port: 0 });
  try {
    const ref = await studio.engine.captureExperience({ by: "test operator", title: "Controlled source" }, { answer: "The controlled report omitted a requested input field." });
    const drafted = await studio.engine.call("learning.draft", { objective: "Controlled source attribution", feedback_refs: [ref], new_asset_ids: ["offline-review-source"] }, { kind: "workspace" }, "offline-draft", { controlled: true }) as { request: JsonObject };
    const runtime = { kind: "contract_test", version: "1" }, id = "study-manual-offline-review";
    await studio.engine.createStudy(drafted.request, runtime, id); await studio.engine.begin(id, runtime);
    assert.equal((await studio.engine.study(id)).conversation, null);
    const diagnosis = await studio.engine.call("learning.diagnose", { findings: [{ hypothesis: "Controlled input coverage should be reported with the source.", owner: "asset", asset_ids: ["offline-review-source"], status: "supported", intervention: "edit", predicts: { change: "The next work of this kind does what the change asks.", not_when: "Work of another kind." }, content: "method", support_refs: [ref], quotes: [{ ref, text: "The controlled report omitted a requested input field." }], next_check: "Inspect the next controlled report." }], walked: [{ stage: "member_execution", given: "right", made: "wrong", ref }] }, { kind: "study", study_id: id }, "offline-diagnosis", { controlled: true }) as { artifact_id: string };
    const proposed = await studio.engine.call("assets.propose", { asset_id: "offline-review-source", asset: { kind: "skill", name: "Controlled original reader", scope: "Controlled input schemas", content: { instructions: "Read requested original fields and state unresolved inputs." } }, evidence_refs: [ref], rationale: "Controlled scope test", diagnosis_ref: diagnosis.artifact_id, placement: { nodes: ["research-assistant"], reason: "Controlled reader fixture" } }, { kind: "study", study_id: id }, "offline-proposal", { controlled: true }) as { proposal_id: string };
    const response = await fetch(`http://127.0.0.1:${gateway.port}/api/proposals/${proposed.proposal_id}/review`, { method: "POST", headers: { "x-raqs-token": gateway.token } });
    const body = await response.json(); assert.equal(response.status, 200, JSON.stringify(body)); assert.equal(invoked, 1);
    assert.equal((await studio.engine.modelBudgetStatus()).calls, 1);
  } finally { await gateway.close(); await studio.close(); await fixture.close(); }
});
