// Addresses of the project workbench and Documents (platform design §131): a project page names the member read in its
// canvas by that member's own address, Documents names its view and scope, and the agent reads both as the user's view.
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkTarget, describeView, parseUrl, urlOf } from "../src/shared/pages.ts";

const parse = (url: string) => {
  const at = new URL(url, "http://studio.local");
  return parseUrl(at.pathname, at.search);
};

test("a project page carries the member it reads as that member's own address", () => {
  for (const read of ["/studies/study-1?run=run-2", "/artifacts/output-3", "/resources/res-4?section=s2&revision=r1", `/notes?path=${encodeURIComponent("projects/project-a/notes/plan.md")}`, "/c/17?at=9"]) {
    const target = checkTarget("project", { id: "project-a", read });
    assert.deepEqual(parse(urlOf(target)), target, `${read} survives the round trip`);
    const inner = new URL(target.params.read!, "http://studio.local");
    assert.equal(urlOf(parseUrl(inner.pathname, inner.search)), read, "the read address opens the same page on its own");
  }
  assert.deepEqual(parse("/projects/project-a"), { page: "project", params: { id: "project-a" } }, "without read it is the overview");
  const pair = checkTarget("project", { id: "project-a", read: "/studies/study-1", beside: `/notes?path=${encodeURIComponent("projects/project-a/notes/plan.md")}` });
  assert.deepEqual(parse(urlOf(pair)), pair, "two readers side by side are one address (§135)");
  assert.match(describeView(pair), /read=\/studies\/study-1, beside=\/notes\?path=/, "the agent sees both");
  assert.match(describeView(checkTarget("project", { id: "project-a", read: "/studies/study-1" })), /read=\/studies\/study-1/, "the agent sees what the user reads");
});

test("a project page can open at one of its folders, and the agent is told which (A+, maintainer 2026-10-30)", () => {
  const atFolder = checkTarget("project", { id: "project-a", folder: "Round 1/References" });
  assert.deepEqual(parse(urlOf(atFolder)), atFolder, "the folder survives the round trip");
  assert.equal(urlOf(atFolder), "/projects/project-a?folder=Round+1%2FReferences");
  assert.match(describeView(atFolder), /folder=Round 1\/References/, "the agent sees the folder shown");
  assert.throws(() => checkTarget("project", { id: "project-a", shelf: "Round 1" }), "an unknown parameter is still refused");
});

test("Documents names its view and scope; the old list addresses stay pages of their own", () => {
  assert.deepEqual(parse("/documents?type=artifacts&scope=none"), { page: "documents", params: { type: "artifacts", scope: "none" } });
  assert.deepEqual(parse("/documents"), { page: "documents", params: {} });
  assert.equal(urlOf({ page: "documents", params: { type: "notes", scope: "project-a" } }), "/documents?type=notes&scope=project-a");
  assert.deepEqual(parse("/artifacts"), { page: "artifacts", params: {} });
  assert.deepEqual(parse("/resources"), { page: "resources", params: {} });
  assert.equal(parse("/artifacts/output-3").page, "artifact", "a detail page keeps its address");
});
