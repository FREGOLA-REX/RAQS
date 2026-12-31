// Project folders (platform design §131): the gateway places only a project's members; the agent's project context
// names the user's folders with each member's reader, project_folder lists a folder, and a conversation that moves to
// another project leaves its place in the old one.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { startGateway } from "../src/http/server.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

const projectNote = (messages: readonly Message[]) =>
  messages.filter((message) => message.role === "system" && typeof message.content === "string" && message.content.startsWith("[Project ")).map((message) => message.content as string).join("\n");

test("folders arrange a project's members for the user and for the agent, without moving them", async () => {
  const seen: string[] = [];
  const listed: string[] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    if (last.role === "user") seen.push(projectNote(messages));
    if (last.role === "user" && text.includes("Keep")) return call("write", { path: "notes/round1.md", content: "# Round 1\nMomentum first.\n" });
    if (last.role === "toolResult" && last.toolName === "write") return call("output_submit", { title: "Round 1 plan", file: "notes/round1.md" });
    if (last.role === "user" && text.includes("Compare")) return call("project_folder", { folder: "Round 1" });
    if (last.role === "toolResult" && last.toolName === "project_folder") {
      listed.push(text);
      return say("Listed.");
    }
    return say("Done.");
  });
  const studio = await openStudio(fixture, models, "project-folders");
  const gateway = await startGateway(studio, { port: 0 });
  const base = `http://127.0.0.1:${gateway.port}`;
  const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-raqs-token": gateway.token }, body: JSON.stringify(body) });
  try {
    const project = await studio.engine.createProject({ name: "Momentum line", description: "", dataset: null, defaults: {}, preferences: "" });
    const other = await studio.engine.createProject({ name: "Another line", description: "", dataset: null, defaults: {}, preferences: "" });
    const { id } = await studio.conversations.create("Momentum", { project: project.id });
    const loose = await studio.conversations.create("Loose");
    await studio.conversations.send(id, "Keep a note of round one");
    await studio.harness.waitForIdle(BG);
    const output = (await studio.engine.outputs({ project: project.id })).outputs[0]!;
    const note = `projects/${project.id}/notes/round1.md`;

    assert.equal((await post(`/api/projects/${project.id}/folders`, { action: "create", path: "Round 1" })).status, 200);
    for (const [kind, ref] of [["conversation", id], ["output", output.id], ["file", note]] as const) {
      const placed = await post(`/api/projects/${project.id}/placements`, { kind, ref, folder: "Round 1" });
      assert.equal(placed.status, 200, `${kind} is a member and can be placed`);
    }
    // A conversation's folder comes with it wherever conversations are listed (§193 P3), derived from the placement.
    const get = async (path: string) => (await fetch(`${base}${path}`, { headers: { "x-raqs-token": gateway.token } })).json();
    const listed0 = (await get("/api/conversations")).conversations as { id: string; folder?: string }[];
    assert.equal(listed0.find((item) => item.id === id)?.folder, "Round 1");
    assert.equal(listed0.find((item) => item.id === loose.id)?.folder, undefined, "a conversation outside any project has none");
    assert.equal(((await get(`/api/projects/${project.id}`)).conversations as { id: string; folder?: string }[]).find((item) => item.id === id)?.folder, "Round 1");
    const refused = await post(`/api/projects/${project.id}/placements`, { kind: "conversation", ref: loose.id, folder: "Round 1" });
    assert.equal(refused.status, 409, "a conversation outside the project is not placed there");
    assert.equal(studio.files.read(note), "# Round 1\nMomentum first.\n", "placing a file never moves it");

    await studio.conversations.send(id, "Compare what is in Round 1");
    await studio.harness.waitForIdle(BG);
    const context = seen.at(-1)!;
    assert.match(context, /The user's folders in this project \(what is not in one is at the project root\):\n- Round 1: /);
    assert.match(context, new RegExp(`output “Round 1 plan” \\(${output.id}, output_read\\)`), "an output names its reader");
    assert.match(context, /file “notes\/round1\.md” \(projects\/[^,]+\/notes\/round1\.md, read\)/, "a file names its path and reader");
    assert.match(context, /conversation “Momentum” \(/, "a conversation is named by its title");
    const folder = JSON.parse(listed.at(-1)!) as { folder: string; total: number; next?: string; members: { kind: string; id: string; read_with?: string }[] };
    assert.equal(folder.folder, "Round 1");
    assert.deepEqual([folder.total, folder.next], [3, undefined], "the total is stated, as the tree states it; one page holds it all");
    assert.deepEqual(folder.members.map((member) => member.kind).sort(), ["conversation", "file", "output"]);
    assert.equal(folder.members.find((member) => member.kind === "output")?.read_with, "output_read");

    // The tree read (§193 P1): one folder's members with titles and identities; the root and the folders counted.
    const tree = await get(`/api/projects/${project.id}/tree?folder=${encodeURIComponent("Round 1")}`) as { folders: { path: string; counts: Record<string, number> }[]; items: { kind: string; ref: string; title: string; objectKey: string }[]; total: number };
    assert.deepEqual(tree.folders, [{ path: "Round 1", counts: { conversation: 1, output: 1, file: 1 } }]);
    assert.deepEqual(tree.items.map((item) => item.kind).sort(), ["conversation", "file", "output"]);
    assert.equal(tree.items.find((item) => item.kind === "output")?.title, "Round 1 plan", "an output's title is read for its page");
    assert.equal(tree.items.find((item) => item.kind === "output")?.objectKey, `artifact:${output.id}`);
    assert.equal((await fetch(`${base}/api/projects/${project.id}/tree?folder=Nowhere`, { headers: { "x-raqs-token": gateway.token } })).status, 404);
    // A folder never drops a member: a placed output outside the page listed is read by its id.
    const placedOutputs = await get(`/api/outputs?project=${project.id}&kept=true&query=nothing-matches-this&placed=true`) as { outputs: { id: string }[] };
    assert.deepEqual(placedOutputs.outputs.map((item) => item.id), [output.id]);
    await studio.conversations.move(id, other.id);
    assert.equal(((await get("/api/conversations")).conversations as { id: string; folder?: string }[]).find((item) => item.id === id)?.folder, undefined, "moved to another project, it is at that project's root");
    const left = (await studio.engine.project(project.id)).placements;
    assert.ok(!left.some((item) => item.kind === "conversation"), "the moved conversation leaves its place in the old project");
    assert.ok(left.some((item) => item.kind === "file" && item.ref === note), "a file that stayed keeps its place");
  } finally {
    await gateway.close();
    await studio.close();
  }
});
