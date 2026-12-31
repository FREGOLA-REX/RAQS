// A shared asset or request is not the identity of a candidate's authorizing defect.
import assert from "node:assert/strict";
import test from "node:test";
import type { EngineClient, JsonObject, ProposalItem } from "../src/engine/client.ts";
import { interventionPoints } from "../src/learning/curator.ts";
import { explainedDefects, explainedRoots } from "../src/learning/replay.ts";

test("same-asset candidates attach only to the defects their own diagnosis authorizes, including a shared request", () => {
  const defects = [{ id: "d1", root: "7/shared" }, { id: "d2", root: "7/shared" }];
  const asset = "playbook-agent-reader";
  const diagnosis: JsonObject = { artifact_id: "art-final", findings: defects.map(defect => ({
    owner: "asset", status: "supported", intervention: "edit", predicts: { change: "The next work of this kind does what the change asks.", not_when: "Work of another kind." }, asset_ids: [asset], explains: [defect.id],
    node: "agent-reader", content: "practice",
  })) };
  const candidates = ["one", "two", "unknown"].map(id => ({ id, asset_id: asset })) as ProposalItem[];
  const authorization = new Map([["one", new Set(["d1"])], ["two", new Set(["d2"])]]);
  const points = interventionPoints(diagnosis, candidates, undefined, authorization);
  assert.deepEqual(points.map(point => point.candidates), [["one"], ["two"]]);
  assert.deepEqual(interventionPoints(diagnosis, candidates, new Set(["d2"]), authorization).map(point => point.candidates), [["two"]]);
  assert.deepEqual(interventionPoints(diagnosis, candidates, undefined, new Map()).map(point => point.candidates), [[], []], "unavailable authorization cannot be inferred from a shared asset");
});

test("separate same-asset diagnosis projections retain exact defects through replay and ledger consumption", async () => {
  const asset = "playbook-agent-reader";
  const findings = [1, 2].map(index => ({ owner: "asset", status: "supported", intervention: "edit", predicts: { change: "The next work of this kind does what the change asks.", not_when: "Work of another kind." }, asset_ids: [asset], explains: [`d${index}`] }));
  const candidates = [1, 2].map(index => ({ id: `proposal-${index}`, asset_id: asset, source: "study-joint" })) as ProposalItem[];
  const engine = {
    brief: async () => ({ request: { defects: [{ id: "d1", root: "7/shared" }, { id: "d2", root: "7/shared" }] } }),
    proposalEvidence: async (id: string) => [{ kind: "evidence_projection", source_kind: "diagnosis", shortened: false, content: JSON.stringify({ source_ref: `art-${id}`, content: { findings: [findings[candidates.findIndex(candidate => candidate.id === id)]] } }) }],
  } as unknown as EngineClient;
  const authorizing = new Map(await Promise.all(candidates.map(async candidate => [candidate.id, new Set(await explainedDefects(engine, candidate))] as const)));
  assert.deepEqual([...authorizing.values()].map(ids => [...ids]), [["d1"], ["d2"]]);
  assert.deepEqual(await explainedRoots(engine, candidates[0]!), ["7/shared"]);
  assert.deepEqual(await explainedRoots(engine, candidates[1]!), ["7/shared"]);
  const points = interventionPoints({ artifact_id: "art-final", findings }, candidates, undefined, authorizing);
  assert.deepEqual(points.map(point => point.candidates), [["proposal-1"], ["proposal-2"]]);
  const unavailable = { proposalEvidence: async () => { throw new Error("unavailable"); } } as unknown as EngineClient;
  assert.equal(await explainedDefects(unavailable, candidates[0]!), undefined);
});
