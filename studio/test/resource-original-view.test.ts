import assert from "node:assert/strict";
import { test } from "node:test";
import { originalAddress, originalOffer } from "../web/src/ui/resourceSource.ts";

test("the reader offers a PDF's page, opens text files, downloads Office files and says when nothing was kept (§161)", () => {
  assert.equal(originalOffer({ format: "pdf", kept: true }), "page");
  assert.equal(originalOffer({ format: "markdown", kept: true }), "open");
  assert.equal(originalOffer({ format: "text", kept: true }), "open");
  assert.equal(originalOffer({ format: "docx", kept: true }), "download");
  assert.equal(originalOffer({ format: "file", kept: true }), "download");
  assert.equal(originalOffer({ format: "pdf", kept: false }), "missing");
  assert.equal(originalOffer({ format: "web", kept: true }), undefined, "a web snapshot opens its live page instead");
  assert.equal(originalOffer(undefined), undefined);
});

test("the original's address names its revision, and a page with the in-place viewer's options", () => {
  assert.equal(originalAddress("res-1", "abc"), "/api/resources/res-1/original?revision=abc");
  assert.equal(originalAddress("res-1", "abc", 2), "/api/resources/res-1/original?revision=abc#page=2");
  assert.equal(originalAddress("res-1", "abc", 2, true), "/api/resources/res-1/original?revision=abc#page=2&navpanes=0&view=FitH");
});
