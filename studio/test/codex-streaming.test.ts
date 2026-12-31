// The Codex CLI provider through Codex's app-server (platform design §185), against a stand-in: the reply's message is
// streamed as it is written and the recorded message is the whole reply; the thread keeps the owner's MCP servers,
// service tier and personality out; a server that cannot take the call leaves it to exec; a failed turn, an abort and
// a retried reply behave as exec's do.

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Type, type AssistantMessageEvent } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { codexProvider, messageSoFar, setCodexSwitches } from "../src/models/codex.ts";
import { installCodexStandIn } from "./codex-stand-in.ts";

let directory: string;


before(async () => {
  directory = await mkdtemp(join(tmpdir(), "raqs-codex-stream-test-"));
  await installCodexStandIn(directory);
  process.env.CODEX_RECORD = join(directory, "record");
  process.env.CODEX_HOME = directory;
  await writeFile(join(directory, "auth.json"), "{}");
  setCodexSwitches(() => ({ argumentsNote: true, replyLanguage: true, sharedShapes: false, streaming: true }));
});

after(async () => {
  setCodexSwitches(() => ({ argumentsNote: true, replyLanguage: true, sharedShapes: false, streaming: false }));
  await rm(directory, { recursive: true, force: true });
});

const context = {
  systemPrompt: "You are the research copilot.",
  messages: [{ role: "user" as const, content: "Which datasets are there?", timestamp: 1 }],
  tools: [{ name: "workspace_overview", description: "List datasets.", parameters: Type.Object({}) }],
};
const recorded = async (name: string) => JSON.parse(await readFile(`${process.env.CODEX_RECORD}.${name}`, "utf8"));

async function streamed(options: { sessionId?: string; signal?: AbortSignal; startupTimeoutMs?: number; turnTimeoutMs?: number } = {}) {
  const models = createModels();
  models.setProvider(codexProvider(join(directory, "codex"), {
    ...(options.startupTimeoutMs !== undefined ? { startupTimeoutMs: options.startupTimeoutMs } : {}),
    ...(options.turnTimeoutMs !== undefined ? { turnTimeoutMs: options.turnTimeoutMs } : {}),
  }));
  const stream = models.streamSimple(models.getModel("codex", "gpt-5-pro")!, context, { reasoning: "high", ...(options.sessionId ? { sessionId: options.sessionId } : {}), ...(options.signal ? { signal: options.signal } : {}) });
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) events.push(event);
  return { events, message: await stream.result() };
}

test("the message as far as its JSON has come: escapes decoded, an unfinished escape and half a surrogate pair held back", () => {
  assert.equal(messageSoFar(""), undefined);
  assert.equal(messageSoFar('{"mess'), undefined);
  assert.equal(messageSoFar('{"message":"'), "");
  assert.equal(messageSoFar('{ "message" : "Two lines\\nand a \\"quote'), 'Two lines\nand a "quote');
  assert.equal(messageSoFar('{"message":"ends with \\'), "ends with ");
  assert.equal(messageSoFar('{"message":"caf\\u00'), "caf");
  assert.equal(messageSoFar('{"message":"caf\\u00e9 \\ud83d'), "café ");
  assert.equal(messageSoFar('{"message":"caf\\u00e9 \\ud83d\\ude00"'), "café 😀");
  assert.equal(messageSoFar('{"message":"Done.","tool_calls":[{"name":"x"'), "Done.", "what follows the message is not the message");
  assert.equal(messageSoFar('{"tool_calls":[],"message":"late"'), undefined, "only a leading message streams");
});

test("through the app-server the message streams as it is written, and the recorded message is the whole reply", async () => {
  process.env.CODEX_MODE = "ok";
  const text = "The workspace has two datasets: SSE 50 daily bars and a simulated market.";
  process.env.CODEX_REPLY = JSON.stringify({ message: text, tool_calls: [{ name: "workspace_overview", arguments_json: "{}" }] });
  const { events, message } = await streamed();
  const deltas = events.filter((event) => event.type === "text_delta");
  const done = events.findIndex((event) => event.type === "done");
  assert.ok(deltas.length > 3, `${deltas.length} deltas`);
  assert.equal(deltas.map((event) => (event as { delta: string }).delta).join(""), text);
  assert.ok(events.findIndex((event) => event.type === "text_delta") < events.findIndex((event) => event.type === "toolcall_start"), "text before the tool call");
  assert.deepEqual(events.filter((event) => event.type === "start" || event.type === "text_start").length, 2, "one start, one text start");
  assert.equal(events.at(done - 0)?.type, "done");
  assert.deepEqual(message.content.map((block) => block.type), ["text", "toolCall"]);
  assert.equal((message.content[0] as { text: string }).text, text);
  assert.equal(message.usage.input, 1000);
  assert.equal(message.usage.cacheRead, 300);
  // The thread keeps the owner's settings out, and the turn carries the effort and the reply schema.
  const thread = await recorded("thread");
  assert.deepEqual([thread.ephemeral, thread.sandbox, thread.approvalPolicy, thread.serviceTier, thread.personality], [true, "read-only", "never", null, "none"]);
  assert.deepEqual(thread.config, { "mcp_servers.repl.enabled": false, "mcp_servers.docs.enabled": false });
  const turn = await recorded("turn");
  assert.equal(turn.effort, "high");
  assert.deepEqual(Object.keys(turn.outputSchema.properties), ["message", "tool_calls"]);
  assert.match(turn.input[0].text, /# Instructions\nYou are the research copilot\./);
  const args = await recorded("server-args");
  assert.equal(args[0], "app-server");
  assert.ok(args.includes("notify=[]") && args.includes("shell_tool") && args.includes('web_search="disabled"'));
  assert.ok(args.some((arg: string) => arg.startsWith("model_instructions_file=")), "the protocol replaces Codex's persona, as on exec");
});

test("a server that cannot take the call leaves it to exec; a turn that fails after starting is that turn's failure", async () => {
  process.env.CODEX_REPLY = JSON.stringify({ message: "From exec.", tool_calls: [] });
  for (const mode of ["no-server", "no-thread"]) {
    process.env.CODEX_MODE = mode;
    await rm(`${process.env.CODEX_RECORD}.exec`, { force: true });
    const { message } = await streamed();
    assert.equal(message.stopReason, "stop", mode);
    assert.equal((message.content[0] as { text: string }).text, "From exec.", mode);
    assert.ok((await recorded("exec")).args.includes("--ignore-user-config"), mode);
  }
  process.env.CODEX_MODE = "fail-turn";
  await rm(`${process.env.CODEX_RECORD}.exec`, { force: true });
  const { message } = await streamed();
  assert.equal(message.stopReason, "error");
  assert.match(message.errorMessage ?? "", /stream disconnected before completion/);
  await assert.rejects(readFile(`${process.env.CODEX_RECORD}.exec`), "not run again through exec");
});

test("an abort ends the server's call; a reply asked again in English replaces what streamed", async () => {
  process.env.CODEX_MODE = "hang";
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 300);
  const aborted = await streamed({ signal: controller.signal });
  assert.equal(aborted.message.stopReason, "aborted");
  process.env.CODEX_MODE = "ok";
  process.env.CODEX_REPLY = JSON.stringify({ message: "工作区里有两个数据集：上证五十成分股的日线数据，以及一个模拟市场。", tool_calls: [] });
  process.env.CODEX_REPLY_AGAIN = JSON.stringify({ message: "There are two datasets: SSE 50 daily bars and a simulated market.", tool_calls: [] });
  const { events, message } = await streamed({ sessionId: "conversation-1" });
  assert.equal((message.content[0] as { text: string }).text, "There are two datasets: SSE 50 daily bars and a simulated market.");
  const end = events.find((event) => event.type === "text_end") as { content: string; partial: { content: { text?: string }[] } };
  assert.equal(end.content, "There are two datasets: SSE 50 daily bars and a simulated market.");
  assert.equal(end.partial.content[0]!.text, end.content, "every later partial shows the final reply");
  const streamedText = events.filter((event) => event.type === "text_delta").map((event) => (event as { delta: string }).delta).join("");
  assert.equal(streamedText, "工作区里有两个数据集：上证五十成分股的日线数据，以及一个模拟市场。", "the retried reply is not streamed again");
});

test("app-server startup hang falls back to exec; systemError and fatal-error idle fail fast without hanging", async () => {
  process.env.CODEX_REPLY = JSON.stringify({ message: "Recovered via exec.", tool_calls: [] });
  process.env.CODEX_MODE = "startup-hang";
  await rm(`${process.env.CODEX_RECORD}.exec`, { force: true });
  const fallback = await streamed({ startupTimeoutMs: 250, turnTimeoutMs: 10_000 });
  assert.equal(fallback.message.stopReason, "stop");
  assert.equal((fallback.message.content[0] as { text: string }).text, "Recovered via exec.");
  assert.ok((await recorded("exec")).args.includes("--ignore-user-config"));

  for (const mode of ["system-error", "error-idle-hang"] as const) {
    process.env.CODEX_MODE = mode;
    const t0 = Date.now();
    const res = await streamed({ turnTimeoutMs: 30_000 });
    assert.equal(res.message.stopReason, "error", mode);
    assert.match(res.message.errorMessage ?? "", /network error:.*stream disconnected before completion/, mode);
    assert.ok(Date.now() - t0 < 5_000, `${mode} must fail fast instead of hanging until turn timeout`);
  }
});
