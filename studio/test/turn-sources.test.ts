import assert from "node:assert/strict";
import { test } from "node:test";
import { sourcesLine, turnSources } from "../web/src/chat/turnSources.ts";

test("an answer's sources come from its turn's reads, once each, internal reads left out", () => {
  const sources = turnSources([
    { name: "workspace_overview", arguments: {} },
    { name: "data_describe", arguments: { dataset: "data-1" } },
    { name: "data_describe", arguments: { dataset: "data-1" } },
    { name: "study_inspect", arguments: { study_id: "study-1" } },
    { name: "resource_outline", arguments: { resource_id: "res-1" } },
    { name: "resource_read", arguments: { resource_id: "res-1", section: "n3" } },
    { name: "resource_read", arguments: { resource_id: "res-1", section: "n4" } },
    { name: "web_read", arguments: { url: "https://quote.eastmoney.com/sh600000.html", question: "price" } },
    { name: "web_read", arguments: { url: "javascript:alert(1)" } },
    { name: "artifact_read", arguments: { artifact_id: "art-0123456789abcdef01234567:/factors/summary" } },
    { name: "web_search", arguments: { query: "SSE 50 momentum" } },
    { name: "skill_read", arguments: { skill: "x" } },
    { name: "memory_read", arguments: {} },
  ]);
  assert.deepEqual(sources.map((source) => [source.kind, source.reads]), [["dataset", 2], ["report", 1], ["document", 3], ["web", 1], ["record", 1], ["search", 1]]);
  assert.deepEqual((sources[2] as { sections: string[] }).sections, ["n3", "n4"]);
  assert.equal((sources[4] as { id: string }).id, "art-0123456789abcdef01234567");
  assert.equal(sourcesLine(sources), "1 dataset · 1 research report · 1 document · 1 web page · 1 recorded result · 1 search");
  assert.equal(sourcesLine([]), "");
});
