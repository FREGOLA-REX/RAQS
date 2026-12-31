import assert from "node:assert/strict";
import { test } from "node:test";
import { checkTarget, urlOf, parseUrl } from "../src/shared/pages.ts";
import { sourceAddress, sourceDate, sourceTarget } from "../web/src/ui/resourceSource.ts";

test("a source evidence link preserves its immutable revision and section through the shared router", () => {
  const revision = "a".repeat(64);
  const target = sourceTarget(`res-web-example@${revision}:p3[20:80]+p4[0:12]`)!;
  assert.deepEqual(target, { page: "resource", params: { id: "res-web-example", revision, section: "p3" } });
  const checked = checkTarget(target.page, target.params), url = new URL(urlOf(checked), "http://127.0.0.1:8896");
  assert.deepEqual(parseUrl(url.pathname, url.search), checked);
  assert.equal(sourceTarget(`res-web-example@${revision}:section-one`)?.params.section, "section-one");
  assert.deepEqual(sourceTarget("res-web-example"), { page: "resource", params: { id: "res-web-example" } });
  assert.equal(sourceTarget("art-a123456789"), undefined);
  assert.equal(sourceTarget("res-web-example@invalid:p1"), undefined);
});

test("web source metadata cannot turn unsafe or credential-bearing addresses into links", () => {
  assert.equal(sourceAddress({ final_url: "https://www.w3.org/actual", source_url: "https://www.w3.org/requested" })?.href, "https://www.w3.org/actual");
  assert.equal(sourceAddress({ final_url: "javascript:alert(1)", source_url: "https://www.w3.org/source" })?.href, "https://www.w3.org/source");
  for (const source_url of ["javascript:alert(1)", "data:text/html,hello", "file:///private/report", "https://name:secret@example.com/report", "/relative", "bad address"]) assert.equal(sourceAddress({ source_url }), undefined);
  assert.equal(sourceAddress(undefined), undefined);
  assert.equal(sourceDate("date not supplied"), "date not supplied");
});
