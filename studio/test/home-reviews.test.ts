import { test } from "node:test";
import assert from "node:assert/strict";
import { type HomeReview, reviewEntry } from "../web/src/pages/homeReviews.ts";
import { proposalAnchorId } from "../web/src/ui/useProposalAnchor.ts";
import { urlOf } from "../src/shared/pages.ts";

const proposal = (changes: Partial<HomeReview> = {}): HomeReview => ({ id: "proposal-exact", asset_id: "strategy-own-id", asset: { kind: "strategy", name: "Same title" }, standing: "waiting", parent: null, source: "study-source", created: 10, ...changes });
const kind = (value: string) => ({ kind: value, name: "Same title", scope: "", content: {} });

test("new and updated strategies both open their own exact review, independently of record availability", () => {
  for (const parent of [null, kind("strategy")]) {
    const entry = reviewEntry(proposal({ parent }));
    assert.equal(urlOf(entry.target), "/strategies/strategy-own-id");
    assert.equal(entry.fragment, "proposal:proposal-exact");
    assert.equal(entry.action, "Review proposal");
  }
  assert.notEqual(urlOf(reviewEntry(proposal({ asset_id: "another-strategy" })).target), urlOf(reviewEntry(proposal()).target));
});

test("Skill packages use Skills; calculation Methods do not get an invented approval route", () => {
  assert.equal(urlOf(reviewEntry(proposal({ asset: kind("skill") })).target), "/agents?tab=skills");
  const computation = reviewEntry(proposal({ asset: kind("custom_method") }));
  assert.equal(urlOf(computation.target), "/studies/study-source");
  assert.equal(computation.fragment, undefined);
  assert.equal(computation.action, "Read source report");
});

test("organization-owned changes and unsupported kinds keep real object identities and native fragments", () => {
  for (const value of ["organization", "agent", "playbook", "memory_entry", "usercard"]) {
    const entry = reviewEntry(proposal({ id: "revision / 2", asset: kind(value) }));
    assert.equal(urlOf(entry.target), "/agents");
    assert.equal(proposalAnchorId(`#${encodeURIComponent(entry.fragment!)}`), "revision / 2");
  }
  assert.equal(urlOf(reviewEntry(proposal({ asset: kind("future-kind"), source: "study-exact-original" })).target), "/studies/study-exact-original");
  assert.equal(proposalAnchorId("#proposal:proposal-unencoded"), "proposal-unencoded");
  for (const value of ["", "#unrelated", "#proposal:", "#proposal%ZZ"]) assert.equal(proposalAnchorId(value), undefined);
});
