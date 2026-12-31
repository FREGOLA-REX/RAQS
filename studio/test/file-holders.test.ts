// What holds a workspace file (platform design §132): an Artifact's body says whose body it is, a file an Artifact
// carries names that Artifact, and a working file no Artifact holds says nothing more. Paths and identities are unchanged.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { conversationId } from "../src/agent/documents.ts";
import { bodyOf, bodyPath } from "../src/shared/file-version.ts";
import { startGateway } from "../src/http/server.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

type Listed = { path: string; by: string; artifact?: string; held: { id: string; title: string; state: string; as: string }[] };

test("a file's holders: the Artifact it is the body of, the Artifacts whose text it is, or none", async () => {
  const submitted: string[] = [];
  const models = scriptedModels(({ last, text }) => {
    if (last.role === "toolResult" && last.toolName === "output_submit") submitted.push(JSON.parse(text).output);
    if (last.role === "user" && text.includes("Keep")) return call("write", { path: "notes/plan.md", content: "# Plan\nMomentum first.\n" });
    if (last.role === "toolResult" && last.toolName === "write" && text.includes("plan.md")) return call("write", { path: "notes/scratch.md", content: "# Scratch\nWorking only.\n" });
    if (last.role === "toolResult" && last.toolName === "write") return call("output_submit", { title: "Round 1 plan", file: "notes/plan.md" });
    return say("Done.");
  });
  const studio = await openStudio(fixture, models, "file-holders");
  const gateway = await startGateway(studio, { port: 0 });
  const base = `http://127.0.0.1:${gateway.port}`;
  try {
    const { id } = await studio.conversations.create("Plan");
    await studio.conversations.send(id, "Keep a plan for round one");
    await studio.harness.waitForIdle(BG);
    // The Artifact appears once the turn's answer is in and its outputs are sent; the submission names it.
    await studio.extensions.outputs.sync(conversationId(id)!, BG);
    const output = { id: submitted[0]! };
    const files = ((await (await fetch(`${base}/api/files?by=agent`)).json()) as { files: Listed[] }).files;
    const plan = files.find((item) => item.path.endsWith("notes/plan.md"))!;
    const scratch = files.find((item) => item.path.endsWith("notes/scratch.md"))!;
    assert.deepEqual(plan.held.map((item) => [item.id, item.title, item.state, item.as]), [[output.id, "Round 1 plan", "current", "text"]], "the submitted file names the Artifact whose text it is");
    assert.equal(plan.artifact, undefined, "it is not an Artifact's body");
    assert.deepEqual(scratch.held, [], "a working file no Artifact holds");
    assert.equal(bodyOf(bodyPath("4466", "output-8fa6cac024ecbd7b")), "output-8fa6cac024ecbd7b", "a body path names its output");
    assert.equal(bodyOf("projects/p/outputs/4466/output-8fa6cac024ecbd7b.md"), undefined, "only the platform's body folder");
    for (const body of files.filter((item) => item.artifact)) assert.match(body.path, new RegExp(`^outputs/[^/]+/${body.artifact}\\.md$`), "a body names the Artifact it is the body of");
    const content = (await (await fetch(`${base}/api/files/content?path=${encodeURIComponent(plan.path)}`)).json()) as { held: Listed["held"] };
    assert.deepEqual(content.held.map((item) => item.id), [output.id], "the file's own page reads the same holders");
  } finally {
    await gateway.close();
    await studio.close();
  }
});
