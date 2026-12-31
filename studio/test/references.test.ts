// @ references (platform design §134): a link in the user's message to an object's page is read back into one line
// naming the object's kind, id and reader, beside the user's unchanged words; plain words and other links add nothing.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { referencesIn } from "../src/agent/project.ts";
import { pageLinksIn, pageLinkText } from "../src/shared/pages.ts";
import { type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

test("links to readable pages are named with their kind, id and reader; anything else adds nothing", () => {
  const text = "Compare [Round 1 plan](/artifacts/output-0123456789abcdef) with [the broker report](/resources/res-1?section=n3&revision=abc), "
    + "[the study](/studies/study-9?run=run-2), [my notes](/notes?path=projects%2Fp%2Fnotes%2Fplan.md), [again](/artifacts/output-0123456789abcdef), "
    + "[the project](/projects/project-a) and [a page](https://example.org/x).";
  assert.equal(referencesIn(text), "output “Round 1 plan” (output-0123456789abcdef, output_read); source “the broker report” (res-1, revision abc, section n3, resource_read); "
    + "research report “the study” (study-9, study_inspect); file “my notes” (projects/p/notes/plan.md, read)", "each object once, in the order written");
  // What research is built on (X1): a strategy with its records, a factor and a dataset with their readers.
  assert.equal(referencesIn("Test [Low volatility](/factors/factor-ab12) on [SSE 50 daily](/data/data-fe4f) for [Momentum 20](/strategies/strategy-6577)."),
    "factor “Low volatility” (factor-ab12, factor_read); dataset “SSE 50 daily” (data-fe4f, data_describe); strategy “Momentum 20” (strategy-6577, strategy_records)");
  assert.equal(referencesIn("Compare the momentum report with the plan"), undefined);
  assert.equal(referencesIn("[nowhere](/no-such-page/x)"), undefined, "an address that names no page is left as written");
});

test("the model reads the user's words, then what they reference, then what they are viewing", async () => {
  const seen: string[] = [];
  const models = scriptedModels(({ last, text }) => {
    if (last.role === "user") seen.push(text);
    return say("Read.");
  });
  const studio = await openStudio(fixture, models, "references");
  try {
    const { id } = await studio.conversations.create();
    const words = "What does [Round 1 plan](/artifacts/output-0123456789abcdef) leave out?";
    await studio.conversations.send(id, words, { view: { page: "project", params: { id: "project-a" } } });
    await studio.harness.waitForIdle(BG);
    await studio.conversations.send(id, "And in plain words?");
    await studio.harness.waitForIdle(BG);
    assert.equal(seen[0], `${words}\n\n[Referenced: output “Round 1 plan” (output-0123456789abcdef, output_read)]\n\n[Viewing: Project (project: id=project-a)]`);
    assert.equal(seen[1], "And in plain words?", "no links, no line");
    const entries = await (await studio.harness.conversation((await studio.conversations.conversation(id)).id, BG))!.entries({ order: "ascending" }, 50, undefined, BG);
    const users = entries.items.filter((entry) => entry.kind === "raqs.user").map((entry) => (entry.data as { text: string }).text);
    assert.deepEqual(users, [words, "And in plain words?"], "the user's own text is kept as written");
  } finally {
    await studio.close();
  }
});

test("a reference is written as a plain-worded link to the object's page, and read back as that page", () => {
  const written = pageLinkText("Plan [v2]\n(draft)", { page: "note", params: { path: "projects/p/notes/plan.md" } });
  assert.equal(written, "[Plan v2 (draft)](/notes?path=projects%2Fp%2Fnotes%2Fplan.md)", "brackets and line breaks leave the title");
  assert.deepEqual(pageLinksIn(`See ${written} and [x](/nowhere)`).map((link) => [link.title, link.target]), [["Plan v2 (draft)", { page: "note", params: { path: "projects/p/notes/plan.md" } }]]);
  assert.equal(pageLinkText("", { page: "artifact", params: { id: "output-0123456789abcdef" } }), "[Artifact](/artifacts/output-0123456789abcdef)", "an empty title takes the page's name");
});
