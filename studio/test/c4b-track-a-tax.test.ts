/**
 * RAQS-v0.5 Track A adversarial TDD tests:
 * - C4-TDD-TAX-01: Learned `usercard` draft uses dedicated UserCard review criteria (NOT skill fallback),
 *   and enters ProposalChecks auto-revision and stale rebase.
 * - C4-TDD-TAX-03 / C4-TDD-TAX-05: Canonical 10-kind equality between shared/asset-kinds.ts and web/src/assets/kinds.ts,
 *   with zero retired method/activation/structure/helper kinds.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import { ASSET_KINDS, GUIDANCE_KINDS, LEARNED_KINDS, SKILL_KINDS } from "../src/shared/asset-kinds.ts";
import { ASSET_KINDS as WEB_ASSET_KINDS, KIND as WEB_KIND_LABELS } from "../web/src/assets/kinds.ts";
import { reviewProposal } from "../src/learning/learning.ts";
import { ProposalChecks } from "../src/learning/checks.ts";
import type { EngineClient, ProposalItem } from "../src/engine/client.ts";


test("C4-TDD-TAX-03 & TAX-05: Studio and Web share exact 10 canonical ASSET_KINDS with 0 retired kinds", () => {
  const expected = [
    "skill",
    "strategy",
    "optimizer",
    "agent",
    "playbook",
    "memory_entry",
    "usercard",
    "organization",
    "plugin",
    "custom_method",
  ];
  assert.deepEqual([...ASSET_KINDS], expected);
  assert.deepEqual([...WEB_ASSET_KINDS], expected);
  assert.deepEqual(Object.keys(WEB_KIND_LABELS), expected);
  assert.deepEqual([...SKILL_KINDS], ["skill"]);
  assert.deepEqual([...GUIDANCE_KINDS], ["playbook"]);
  assert.equal(LEARNED_KINDS.has("usercard"), true);
  for (const retired of ["method", "activation", "structure", "helper"]) {
    assert.equal((ASSET_KINDS as readonly string[]).includes(retired), false);
    assert.equal(LEARNED_KINDS.has(retired), false);
  }
});

test("C4-TDD-TAX-01: learned usercard uses dedicated UserCard review brief and enters auto-revision + stale rebase", async () => {
  let capturedSystemPrompt = "";
  const models = {
    getModel: () => ({ id: "fake-review-model" }),
    checkAuth: async () => ({ ok: true }),
    completeSimple: async (_model: unknown, context: { systemPrompt: string }) => {
      capturedSystemPrompt = context.systemPrompt;
      return {
        content: [
          {
            type: "toolCall",
            name: "record_review",
            arguments: {
              passed: false,
              findings: [
                {
                  aspect: "user_standing",
                  verdict: "fail",
                  reasons: "Project-specific convention does not belong in the personal UserCard.",
                },
              ],
            },
          },
        ],
      };
    },
  } as unknown as Models;

  const usercardProposal: ProposalItem = {
    id: "prop-uc-1",
    asset_id: "usercard",
    candidate_version: "v-uc-2",
    parent_version: "v-uc-1",
    standing: "waiting",
    source: "study-uc-1",
    rationale: "User stated a standing formatting preference.",
    distinct_from: [],
    refs: [],
    state: "draft",
    review: null,
    asset: {
      kind: "usercard",
      name: "UserCard",
      scope: "Standing user preferences",
      content: { lines: [{ id: "u-00000001", type: "preference", text: "Prefer concise bullet summaries." }] },
    },
    parent: {
      kind: "usercard",
      name: "UserCard",
      scope: "Standing user preferences",
      content: { lines: [] },
    },
    reviews: [],
    created: 100,
  };

  const fakeEngine = {
    proposalEvidence: async () => [],
    reviewProposal: async () => "rev-1",
    organization: async () => ({ version: "org-1", nodes: [], skills: [], plugins: [], tree: { nodes: {} } }),
    proposals: async () => [
      {
        ...usercardProposal,
        reviews: [{ reviewer: "independent review", passed: false, findings: [{ aspect: "user_standing", verdict: "fail", reasons: "Fix placement." }], artifact_id: "rev-1", created: 101 }],
        revision: { round: 0, limit: 2, of: null, revised: false },
      },
    ],
    assetHistory: async () => ({
      active: "v-uc-live-newer",
      versions: [{ version: "v-uc-live-newer", active: true, asset: usercardProposal.asset }],
    }),
  } as unknown as EngineClient;

  // 1) Review uses dedicated UserCard criteria (not skill fallback)
  const reviewed = await reviewProposal(
    fakeEngine,
    models,
    { provider: "test", modelId: "fake-review-model", thinking: "off" },
    usercardProposal,
    BG,
  );
  assert.equal(reviewed.passed, false);
  assert.match(capturedSystemPrompt, /UserCard/i);
  assert.match(capturedSystemPrompt, /12-line or 1500-character/i);
  assert.match(capturedSystemPrompt, /user_standing, evidence, capacity, withdrawal_respect, placement/);
  assert.doesNotMatch(capturedSystemPrompt, /when-to-use is missing or unclear/i);

  // 2) Auto-revision picks up failed usercard draft (when parent_version == active so rebase does not fire first)
  const revisedIds: string[] = [];
  const failedEngine = {
    ...fakeEngine,
    assetHistory: async () => ({
      active: "v-uc-1",
      versions: [{ version: "v-uc-1", active: true, asset: usercardProposal.parent! }],
    }),
  } as unknown as EngineClient;
  const checksForRevision = new ProposalChecks(
    failedEngine,
    models,
    () => ({ provider: "test", modelId: "fake-review-model", thinking: "off" }),
    async (proposal) => {
      revisedIds.push(proposal.id);
      return true;
    },
    async () => ({ status: "not_replayed", scope: "", reasons: "", capture: "", role: "source", method: "paired-assembly-v2" }),
    async () => ({ sources: [], held: null, protect: [], grounded: true }),
    async () => null,
    async () => true,
    () => false,
    async () => models,
  );
  const didRevise = await checksForRevision.checkOnce();
  assert.equal(didRevise, true);
  assert.deepEqual(revisedIds, ["prop-uc-1"]);

  // 3) Stale rebase picks up passed usercard draft whose parent_version lags active version
  const rebasedIds: string[] = [];
  const staleEngine = {
    ...fakeEngine,
    proposals: async () => [
      {
        ...usercardProposal,
        id: "prop-uc-stale",
        reviews: [{ reviewer: "independent review", passed: true, findings: [{ aspect: "user_standing", verdict: "pass", reasons: "ok" }], artifact_id: "rev-2", created: 102 }],
        revision: { round: 0, limit: 2, of: null, revised: false },
      },
    ],
  } as unknown as EngineClient;
  const checksForRebase = new ProposalChecks(
    staleEngine,
    models,
    () => ({ provider: "test", modelId: "fake-review-model", thinking: "off" }),
    async (proposal) => {
      rebasedIds.push(proposal.id);
      return true;
    },
    async () => ({ status: "not_replayed", scope: "", reasons: "", capture: "", role: "source", method: "paired-assembly-v2" }),
    async () => ({ sources: [], held: null, protect: [], grounded: true }),
    async () => null,
    async () => true,
    () => false,
    async () => models,
  );
  const didRebase = await checksForRebase.checkOnce();
  assert.equal(didRebase, true);
  assert.deepEqual(rebasedIds, ["prop-uc-stale"]);
});
