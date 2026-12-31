// The Codex CLI provider against a stand-in executable: the prompt carries the current instructions, tools and
// conversation; the structured reply becomes text and tool calls; failures and aborts surface as model errors.

import assert from "node:assert/strict";
import type { Message } from "@earendil-works/pi-ai";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Type } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import { codexProvider, otherLanguage, render, REPLY_LANGUAGE, selectStructuredAgentReply } from "../src/models/codex.ts";
import { modelTrouble } from "../src/shared/model-errors.ts";

let directory: string;

/** A stand-in `codex exec`: records its arguments and prompt, then replies with REPLY or fails or hangs. */
const STAND_IN = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const value = (flag) => args[args.indexOf(flag) + 1];
// Its model catalog, where each model carries tools of its own.
if (args[0] === "debug" && args[1] === "models") {
  if (process.env.CODEX_CATALOG === "fail") { process.stderr.write("unknown command"); process.exit(2); }
  console.log(JSON.stringify({ models: [{ slug: "gpt-5-pro", tool_mode: "code_mode_only", multi_agent_version: "v2", experimental_supported_tools: ["clock"], apply_patch_tool_type: "freeform", context_window: 500000 }] }));
  process.exit(0);
}
if (process.env.CODEX_MODE === "exit-before-input") { process.stderr.write("Synthetic CLI exit before consuming prompt"); process.exit(9); }
if (process.env.CODEX_MODE === "hold-before-input") { fs.writeFileSync(process.env.CODEX_HUNG, "ready"); setInterval(() => {}, 1000); return; }
let prompt = "";
process.stdin.on("data", (chunk) => (prompt += chunk));
process.stdin.on("end", () => {
  fs.writeFileSync(process.env.CODEX_RECORD, JSON.stringify({ args, prompt, schema: JSON.parse(fs.readFileSync(value("--output-schema"), "utf8")) }));
  if (process.env.CODEX_MODE === "fail") { process.stderr.write("not signed in"); process.exit(1); }
  if (process.env.CODEX_MODE === "hang") return setTimeout(() => {}, 60000);
  // The first exec hangs, as one in a few hundred did on the real CLI; the next replies.
  if (process.env.CODEX_MODE === "hang-once" && !fs.existsSync(process.env.CODEX_HUNG)) { fs.writeFileSync(process.env.CODEX_HUNG, ""); return setTimeout(() => {}, 60000); }
  // Its own reconnect attempts are error events; it may still complete the turn, or give up without completing it.
  if (process.env.CODEX_MODE === "reconnect" || process.env.CODEX_MODE === "disconnected") console.log(JSON.stringify({ type: "error", message: "Reconnecting... 2/5 (stream disconnected before completion: invalid peer certificate: UnknownIssuer)" }));
  if (process.env.CODEX_MODE === "disconnected") { console.log(JSON.stringify({ type: "error", message: "stream disconnected before completion: invalid peer certificate: UnknownIssuer" })); process.exit(1); }
  if (process.env.CODEX_MODE === "incomplete") { console.log(JSON.stringify({ type: "turn.failed", error: { message: "Incomplete response returned, reason: max_output_tokens" } })); process.exit(1); }
  // The service's screening flags the prompt, every time or only the first time (S1 r51, finding 120).
  if (process.env.CODEX_MODE === "flagged" || (process.env.CODEX_MODE === "flagged-once" && !fs.existsSync(process.env.CODEX_HUNG))) {
    if (process.env.CODEX_MODE === "flagged-once") fs.writeFileSync(process.env.CODEX_HUNG, "");
    console.log(JSON.stringify({ type: "turn.failed", error: { message: "Invalid prompt: your prompt was flagged as potentially violating our usage policy. Please try again with a different prompt" } }));
    process.exit(1);
  }
  if (process.env.CODEX_MODE === "unrouted") { console.log(JSON.stringify({ type: "turn.failed", error: { message: "workspace routing discovery failed" } })); process.exit(1); }
  fs.writeFileSync(value("-o"), (prompt.includes("# Language, again") || prompt.includes("# Empty reply recovery")) && process.env.CODEX_REPLY_AGAIN ? process.env.CODEX_REPLY_AGAIN : process.env.CODEX_REPLY);
  for (const type of (process.env.CODEX_ITEMS || "").split(",").filter(Boolean)) console.log(JSON.stringify({ type: "item.completed", item: { type } }));
  console.log(JSON.stringify({ type: "turn.completed", usage: process.env.CODEX_USAGE ? JSON.parse(process.env.CODEX_USAGE) : { input_tokens: 1200, cached_input_tokens: 200, output_tokens: 30, reasoning_output_tokens: 10 } }));
});
`;

before(async () => {
  directory = await mkdtemp(join(tmpdir(), "raqs-codex-test-"));
  await writeFile(join(directory, "codex"), STAND_IN);
  await chmod(join(directory, "codex"), 0o755);
  process.env.CODEX_RECORD = join(directory, "record.json");
  process.env.CODEX_HOME = directory;
  await writeFile(join(directory, "auth.json"), "{}");
});

after(async () => {
  await rm(directory, { recursive: true, force: true });
});

function setup() {
  const models = createModels();
  models.setProvider(codexProvider(join(directory, "codex")));
  return { models, model: models.getModel("codex", "gpt-5-pro")! };
}

const context = {
  systemPrompt: "You are the research copilot.",
  messages: [{ role: "user" as const, content: "Which datasets are there?", timestamp: 1 }],
  tools: [{ name: "workspace_overview", description: "List datasets.", parameters: Type.Object({}) }],
};

test("a reply with tool calls becomes tool calls, with usage, over a prompt holding instructions, tools and the turn", async () => {
  process.env.CODEX_MODE = "ok";
  process.env.CODEX_REPLY = JSON.stringify({ message: "Looking.", tool_calls: [{ name: "workspace_overview", arguments_json: "{}" }] });
  const { models, model } = setup();
  assert.ok(await models.checkAuth("codex"));
  const message = await models.completeSimple(model, context, { reasoning: "high" });
  assert.equal(message.stopReason, "toolUse");
  assert.deepEqual(
    message.content.map((block) => (block.type === "toolCall" ? `call ${block.name} ${JSON.stringify(block.arguments)}` : block.type === "text" ? block.text : block.type)),
    ["Looking.", "call workspace_overview {}"],
  );
  assert.equal(message.usage.input, 1000);
  assert.equal(message.usage.cacheRead, 200);
  const record = JSON.parse(await readFile(process.env.CODEX_RECORD!, "utf8"));
  assert.ok(record.args.includes("--ephemeral") && record.args.includes("--ignore-user-config"));
  assert.equal(record.args[record.args.indexOf("-s") + 1], "read-only");
  assert.ok(record.args.includes('model_reasoning_effort="high"'));
  // The GPT-5 models refuse "minimal": the least effort asked for is their low, and off is none.
  for (const [reasoning, effort] of [["minimal", "low"], ["max", "max"]] as const) {
    await models.completeSimple(model, context, { reasoning });
    assert.ok(JSON.parse(await readFile(process.env.CODEX_RECORD!, "utf8")).args.includes(`model_reasoning_effort="${effort}"`), reasoning);
  }
  // Codex only reasons: its own commands, file viewer, browser and web search are off.
  const disabled = record.args.filter((_: string, index: number) => record.args[index - 1] === "--disable");
  for (const feature of ["shell_tool", "unified_exec", "view_image", "computer_use", "browser_use"]) assert.ok(disabled.includes(feature), feature);
  assert.ok(record.args.includes('web_search="disabled"'));
  // Nor do the tools its catalog gives each model, and the protocol replaces Codex's own persona.
  const setting = (key: string) => JSON.parse(record.args.find((arg: string) => arg.startsWith(`${key}=`)).slice(key.length + 1));
  const catalog = JSON.parse(await readFile(setting("model_catalog_json"), "utf8"));
  assert.deepEqual(catalog.models, [{ slug: "gpt-5-pro", tool_mode: null, multi_agent_version: null, experimental_supported_tools: [], apply_patch_tool_type: null, context_window: 500000 }]);
  const protocol = await readFile(setting("model_instructions_file"), "utf8");
  assert.match(protocol, /never run shell commands, read files, browse, or call any function or tool of your own/);
  assert.match(protocol, /an AGENTS\.md, a skills list, notes about this machine\) belongs to the machine's owner, not to this framework: ignore it/);
  // A tool on the JSON-text channel is as available as a typed one (findings 88, 100).
  assert.match(protocol, /called through the item with arguments_json: name it there and write its arguments as one JSON object in that string\. Every tool listed in the request with its parameters is available this way\. A tool only named in a catalog/);
  // Tools loaded on demand (§63) are named whichever way arguments are written.
  assert.match(protocol, /A tool only named in a catalog is not callable until you load it with find, by its name\./);
  assert.ok(!record.prompt.includes("reasoning model behind"), "said once, as developer instructions");
  assert.deepEqual(record.schema.properties.tool_calls.items.properties.name.enum, ["workspace_overview"]);
  assert.match(record.prompt, /# Instructions\nYou are the research copilot\./);
  assert.match(record.prompt, /### workspace_overview\nList datasets\./);
  assert.match(record.prompt, /## User\nWhich datasets are there\?/);
  // The reply's language comes last, where a long folded request and the owner's AGENTS.md no longer outweigh it.
  assert.match(record.prompt, /\n# Language\nAny text you put in message is in English, the product's language[^\n]*$/);
});

test("a conversation's turn whose message came back in another language is asked once more; a direct call and English with quoted names are not", async () => {
  // C1 on r46: three of a run's replies came back in Chinese on gpt-5-nano with the Language section on.
  process.env.CODEX_MODE = "ok";
  process.env.CODEX_REPLY = JSON.stringify({ message: "我先确认资料库中的报告和现有研究资源，再据此安排两步计划。", tool_calls: [{ name: "workspace_overview", arguments_json: "{}" }] });
  process.env.CODEX_REPLY_AGAIN = JSON.stringify({ message: "I'll first check the report in the Library and the existing research, then plan the two steps.", tool_calls: [{ name: "workspace_overview", arguments_json: "{}" }] });
  try {
    const { models, model } = setup();
    const turn = await models.completeSimple(model, context, { reasoning: "high", sessionId: "conversation-1" });
    assert.deepEqual(turn.content.map((block) => (block.type === "text" ? block.text : block.type === "toolCall" ? block.name : "")), ["I'll first check the report in the Library and the existing research, then plan the two steps.", "workspace_overview"]);
    assert.match(JSON.parse(await readFile(process.env.CODEX_RECORD!, "utf8")).prompt, /# Language, again\nYour message came back in another language/);
    const direct = await models.completeSimple(model, context, { reasoning: "high" });
    assert.match(direct.content.find((block) => block.type === "text")?.type === "text" ? (direct.content.find((block) => block.type === "text") as { text: string }).text : "", /^我先确认/, "a direct call is not asked again");
  } finally {
    delete process.env.CODEX_REPLY_AGAIN;
  }
  assert.equal(otherLanguage("The report 《动量因子深度报告》 makes eight claims; none was checked to completion against data."), false);
  assert.equal(otherLanguage("好的"), false, "too short to judge");
});

test("the context a turn reports is its prompt's size, not the sum of every request Codex made inside the exec (finding 85)", async () => {
  process.env.CODEX_MODE = "ok";
  process.env.CODEX_REPLY = JSON.stringify({ message: "Done.", tool_calls: [] });
  const { models, model } = setup();
  const long = { ...context, messages: [{ role: "user" as const, content: "A long question about momentum. ".repeat(2000), timestamp: 1 }] };
  await models.completeSimple(model, long);
  const estimate = Math.ceil(JSON.parse(await readFile(process.env.CODEX_RECORD!, "utf8")).prompt.length / 3.5);
  try {
    // One request: the measured input is the size.
    process.env.CODEX_USAGE = JSON.stringify({ input_tokens: estimate + 2000, cached_input_tokens: 4000, output_tokens: 40 });
    const one = await models.completeSimple(model, long);
    assert.equal(one.usage.totalTokens, estimate + 2040);
    // Eight requests summed, as the gpt-5-nano run recorded: the estimate stands for the size; consumption is still counted.
    process.env.CODEX_USAGE = JSON.stringify({ input_tokens: estimate * 8, cached_input_tokens: estimate * 7, output_tokens: 300 });
    const summed = await models.completeSimple(model, long);
    assert.equal(summed.usage.totalTokens, estimate + 300);
    assert.equal(summed.usage.input + summed.usage.cacheRead, estimate * 8);
    // A turn where Codex ran a tool of its own made several requests, whatever the sum looks like.
    process.env.CODEX_USAGE = JSON.stringify({ input_tokens: estimate * 2, cached_input_tokens: 0, output_tokens: 50 });
    process.env.CODEX_ITEMS = "collab_tool_call";
    const own = await models.completeSimple(model, long);
    assert.equal(own.usage.totalTokens, estimate + 50);
  } finally {
    delete process.env.CODEX_USAGE;
    delete process.env.CODEX_ITEMS;
  }
});

test("without a catalog from the CLI a turn still runs, with the protocol", async () => {
  process.env.CODEX_MODE = "ok";
  process.env.CODEX_CATALOG = "fail";
  process.env.CODEX_REPLY = JSON.stringify({ message: "Done.", tool_calls: [] });
  try {
    const { models, model } = setup();
    const message = await models.completeSimple(model, context);
    assert.equal(message.stopReason, "stop", message.errorMessage);
    const record = JSON.parse(await readFile(process.env.CODEX_RECORD!, "utf8"));
    assert.ok(!record.args.some((arg: string) => arg.startsWith("model_catalog_json=")));
    assert.ok(record.args.some((arg: string) => arg.startsWith("model_instructions_file=")));
  } finally {
    delete process.env.CODEX_CATALOG;
  }
});

test("simple tools get typed arguments, so LaTeX in text survives; free-form tools keep a JSON string", async () => {
  process.env.CODEX_MODE = "ok";
  process.env.CODEX_REPLY = JSON.stringify({
    message: "",
    tool_calls: [{ name: "note", arguments: { path: "notes/t.md", content: "$$\\frac{a}{b}$$ \\theta", title: null } }],
  });
  const { models, model } = setup();
  const tools = [
    { name: "note", description: "Write a note.", parameters: Type.Object({ path: Type.String(), content: Type.String(), title: Type.Optional(Type.String()) }) },
    { name: "draft", description: "Free-form protocol.", parameters: Type.Object({ protocol: Type.Object({}, { additionalProperties: true }) }) },
  ];
  const message = await models.completeSimple(model, { ...context, tools });
  const call = message.content.find((block) => block.type === "toolCall");
  assert.deepEqual(call && call.type === "toolCall" ? call.arguments : undefined, { path: "notes/t.md", content: "$$\\frac{a}{b}$$ \\theta" });
  const record = JSON.parse(await readFile(process.env.CODEX_RECORD!, "utf8"));
  const [typed, fallback] = record.schema.properties.tool_calls.items.anyOf;
  assert.deepEqual(typed.properties.arguments.required, ["path", "content", "title"]);
  assert.deepEqual(typed.properties.arguments.properties.title.type, ["string", "null"]);
  assert.deepEqual(fallback.properties.name.enum, ["draft"]);
  assert.ok("arguments_json" in fallback.properties);
});

test("arguments written as JSON text: a complete object with stray brackets after it is taken, anything else is refused saying what was wrong (finding 100)", async () => {
  process.env.CODEX_MODE = "ok";
  const tools = [{ name: "free", description: "Free-form.", parameters: Type.Object({ ideas: Type.Array(Type.Object({}, { additionalProperties: true })) }) }];
  const call = async (reply: { name: string; arguments?: unknown; arguments_json?: string }) => {
    process.env.CODEX_REPLY = JSON.stringify({ message: "", tool_calls: [reply] });
    const { models, model } = setup();
    const block = (await models.completeSimple(model, { ...context, tools })).content.find((item) => item.type === "toolCall");
    return block?.type === "toolCall" ? { arguments: block.arguments, error: block.argumentsError } : undefined;
  };
  // Seen on gpt-5-nano (d1-B-3-r24): the outer reply's closing brackets written inside the string.
  assert.deepEqual(await call({ name: "free", arguments_json: '{"ideas":[{"kind":"costs"}],"budget":{"tool_calls":80}}}] }' }), { arguments: { ideas: [{ kind: "costs" }], budget: { tool_calls: 80 } }, error: undefined });
  // A line of the model's reasoning after the object (d1-A-4-r24) holds no more arguments.
  assert.deepEqual((await call({ name: "free", arguments_json: '{"ideas":[]}}]} DRAFT... Wait output schema work_start' }))?.arguments, { ideas: [] });
  // A key after the object would be lost (d1-B-5-r24): refused.
  const keyed = await call({ name: "free", arguments_json: '{"ideas":[]}]}],"unexplained":[]}' });
  assert.deepEqual(keyed?.arguments, {});
  assert.match(keyed?.error ?? "", /^Your arguments were not one JSON object written as JSON text \(.+\)\. Write them as one JSON object and nothing after it\. You sent:\n\{"ideas":\[\]\}\]\}\],"unexplained":\[\]\}$/);
  // An object that never closes (d1-A-1-r24) is never guessed at.
  assert.match((await call({ name: "free", arguments_json: '{"ideas":[],"objective":"Read it."' }))?.error ?? "", /^Your arguments were not one JSON object/);
});

test("a failing CLI is a model error and an abort stops the process", async () => {
  process.env.CODEX_MODE = "fail";
  const { models, model } = setup();
  const failed = await models.completeSimple(model, context);
  assert.equal(failed.stopReason, "error");
  assert.match(failed.errorMessage ?? "", /not signed in/);
  process.env.CODEX_MODE = "hang";
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 300);
  const started = Date.now();
  const aborted = await models.completeSimple(model, context, { signal: controller.signal });
  assert.equal(aborted.stopReason, "aborted");
  assert.ok(Date.now() - started < 5000);
});

test("a turn stopped while it waits for a Codex process ends at once as aborted (§233)", async () => {
  process.env.CODEX_MODE = "hang";
  const { models, model } = setup();
  const busy = new AbortController();
  // Three hung execs hold every process slot.
  const holding = [1, 2, 3].map(() => models.completeSimple(model, context, { signal: busy.signal }));
  const stop = new AbortController();
  const waiting = models.completeSimple(model, context, { signal: stop.signal });
  await new Promise((resolve) => setTimeout(resolve, 100));
  const stoppedAt = Date.now();
  stop.abort();
  const stopped = await waiting;
  assert.equal(stopped.stopReason, "aborted");
  assert.ok(Date.now() - stoppedAt < 1000, "it did not wait for a slot");
  busy.abort();
  assert.deepEqual((await Promise.all(holding)).map((message) => message.stopReason), ["aborted", "aborted", "aborted"]);
});

test("an early CLI input close is a model failure, never an uncaught pipe error", async () => {
  process.env.CODEX_MODE = "exit-before-input";
  const { models, model } = setup();
  const large = { ...context, messages: [...context.messages, { role: "user" as const, content: "Synthetic complete transport input. ".repeat(120000), timestamp: Date.now() }] };
  const message = await models.completeSimple(model, large, { timeoutMs: 5000 });
  assert.equal(message.stopReason, "error");
  assert.match(message.errorMessage ?? "", /exit 9|input|EPIPE/);
});

test("cancelling a large undrained prompt returns aborted without a process-level pipe failure", async () => {
  process.env.CODEX_MODE = "hold-before-input";
  process.env.CODEX_HUNG = join(directory, "input-hold-ready");
  const { models, model } = setup();
  const controller = new AbortController();
  const large = { ...context, messages: [...context.messages, { role: "user" as const, content: "Synthetic complete transport input. ".repeat(120000), timestamp: Date.now() }] };
  const pending = models.completeSimple(model, large, { signal: controller.signal, timeoutMs: 10000 });
  const deadline = Date.now() + 5000;
  while (!await readFile(process.env.CODEX_HUNG, "utf8").then(text => text === "ready", () => false)) {
    assert.ok(Date.now() < deadline, "the controlled CLI must start before the cancellation");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  controller.abort();
  assert.equal((await pending).stopReason, "aborted");
});

test("a reconnect the CLI recovers from is not a failure; one it gives up on is a network error the platform retries", async () => {
  process.env.CODEX_MODE = "reconnect";
  process.env.CODEX_REPLY = JSON.stringify({ message: "Done." });
  const { models, model } = setup();
  const recovered = await models.completeSimple(model, context);
  assert.equal(recovered.stopReason, "stop", recovered.errorMessage);
  assert.equal(recovered.content[0]?.type === "text" && recovered.content[0].text, "Done.");
  process.env.CODEX_MODE = "disconnected";
  const lost = await models.completeSimple(model, context);
  assert.equal(lost.stopReason, "error");
  assert.match(lost.errorMessage ?? "", /network error: .*stream disconnected before completion: invalid peer certificate/, "the last error, not the first reconnect notice");
  assert.ok(isRetryableAssistantError(lost), "retried with backoff like any network error");
  process.env.CODEX_MODE = "incomplete";
  const incomplete = await models.completeSimple(model, context);
  assert.ok(isRetryableAssistantError(incomplete), "a reply cut off at its output limit is retried, not the end of a unit (finding 95)");
  process.env.CODEX_MODE = "unrouted";
  const unrouted = await models.completeSimple(model, context);
  assert.match(unrouted.errorMessage ?? "", /network error: .*workspace routing discovery failed/);
  assert.ok(isRetryableAssistantError(unrouted), "a service the CLI could not reach is retried too");
});

test("a flagged prompt is tried once more after a pause; a second flag stands and is not retried like a transient error", async () => {
  const models = createModels();
  models.setProvider(codexProvider(join(directory, "codex"), { refusalPauseMs: 50 }));
  const model = models.getModel("codex", "gpt-5-pro")!;
  process.env.CODEX_MODE = "flagged-once";
  process.env.CODEX_HUNG = join(directory, "flagged");
  await rm(process.env.CODEX_HUNG, { force: true });
  process.env.CODEX_REPLY = JSON.stringify({ message: "Done." });
  const passed = await models.completeSimple(model, context);
  assert.equal(passed.stopReason, "stop", passed.errorMessage);
  process.env.CODEX_MODE = "flagged";
  const declined = await models.completeSimple(model, context);
  assert.equal(declined.stopReason, "error");
  assert.ok(!isRetryableAssistantError(declined), "not six minutes of backoff on a prompt the service keeps declining");
  assert.equal(modelTrouble(declined.errorMessage ?? ""), "refused");
});

test("a CLI that never replies is ended at the turn timeout with its process group", async () => {
  process.env.CODEX_MODE = "hang";
  const models = createModels();
  models.setProvider(codexProvider(join(directory, "codex"), { turnTimeoutMs: 400 }));
  const started = Date.now();
  const message = await models.completeSimple(models.getModel("codex", "gpt-5-pro")!, context);
  assert.equal(message.stopReason, "error");
  assert.match(message.errorMessage ?? "", /timed out: no reply within/);
  assert.ok(isRetryableAssistantError(message), "a hung turn is retried, not the end of the unit's work");
  assert.ok(Date.now() - started < 4000);
});

test("a request's own deadline ends a hung exec, and its retries try a fresh one (finding 104)", async () => {
  process.env.CODEX_MODE = "hang-once";
  process.env.CODEX_HUNG = join(directory, "hung");
  process.env.CODEX_REPLY = JSON.stringify({ message: "A title." });
  const { models, model } = setup();
  const started = Date.now();
  const retried = await models.completeSimple(model, context, { timeoutMs: 400, maxRetries: 1 });
  assert.equal(retried.stopReason, "stop", retried.errorMessage);
  assert.equal(retried.content[0]?.type === "text" && retried.content[0].text, "A title.");
  assert.ok(Date.now() - started < 5000, "the request's deadline, not the provider's fifteen minutes");
  await rm(process.env.CODEX_HUNG, { force: true });
  const once = await models.completeSimple(model, context, { timeoutMs: 400 });
  assert.match(once.errorMessage ?? "", /timed out: no reply within/, "no retries unless the request asks: the harness retries research turns itself");
  await rm(process.env.CODEX_HUNG, { force: true });
});

test("the prompt folds later section updates, tool changes, tool results and images in order", () => {
  const { prompt, tools, images } = render([
    { role: "system", content: "Base.", sections: { role: "<role>A</role>", plan: "<plan>old</plan>" }, toolsAdded: context.tools, timestamp: 1 },
    { role: "user", content: [{ type: "text", text: "Look at this" }, { type: "image", data: "aGk=", mimeType: "image/png" }], timestamp: 2 },
    {
      role: "assistant",
      content: [{ type: "toolCall", id: "c1", name: "workspace_overview", arguments: {} }],
      api: "codex-cli",
      provider: "codex",
      model: "gpt-5-pro",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "toolUse",
      timestamp: 3,
    },
    { role: "toolResult", toolCallId: "c1", toolName: "workspace_overview", content: [{ type: "text", text: "{\"datasets\":[]}" }], isError: false, timestamp: 4 },
    { role: "system", content: "", sections: { plan: "<plan>new</plan>" }, toolsRemoved: [{ name: "workspace_overview" }], timestamp: 5 },
  ]);
  assert.deepEqual(tools, []);
  // A catalog change after a restart removes every tool and adds the new definitions in one message.
  const replaced = render([
    { role: "system", content: "Base.", toolsAdded: context.tools, timestamp: 1 },
    {
      role: "system",
      content: "",
      toolsRemoved: [{ name: "workspace_overview" }],
      toolsAdded: [{ ...context.tools[0]!, description: "List datasets, v2." }, { name: "study_evaluate", description: "Evaluate.", parameters: Type.Object({}) }],
      timestamp: 2,
    },
  ]);
  assert.deepEqual(replaced.tools.map((tool) => `${tool.name}: ${tool.description}`), ["workspace_overview: List datasets, v2.", "study_evaluate: Evaluate."]);
  assert.equal(images.length, 1);
  assert.match(prompt, /Base\.\n\n<role>A<\/role>\n\n<plan>new<\/plan>/);
  assert.doesNotMatch(prompt, /<plan>old<\/plan>/);
  assert.match(prompt, /## User\nLook at this\n\[image 1 attached\]/);
  assert.match(prompt, /→ tool call workspace_overview \(id c1\): \{\}/);
  assert.match(prompt, /## Tool result: workspace_overview \(id c1\)\n\{"datasets":\[\]\}/);
  assert.match(prompt, /No tools are available/);
});


test("rendered component measurements exactly account for the visible prompt without retaining source bodies", () => {
  const secret = "UNIQUE_PRIVATE_DOCUMENT_BODY_42";
  const messages: Message[] = [
    { role: "system", content: "Base.", sections: { policy: "Old policy." }, toolsAdded: context.tools, timestamp: 1 },
    { role: "user", content: [{ type: "text", text: `中文😀 ${secret}` }, { type: "image", data: "aGk=", mimeType: "image/png" }], timestamp: 2 },
    { role: "assistant", content: [{ type: "text", text: "Reading the supplied material." }, { type: "toolCall", id: "size-call", name: "workspace_overview", arguments: {} }], api: "codex-cli", provider: "codex", model: "gpt-5-pro", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "toolUse", timestamp: 3 },
    { role: "toolResult", toolCallId: "size-call", toolName: "workspace_overview", content: [{ type: "text", text: secret }], isError: false, timestamp: 4 },
    { role: "system", content: "", sections: { policy: "Current policy." }, toolsRemoved: [{ name: "workspace_overview" }], timestamp: 5 },
  ];
  const rendered = render(messages);
  const size = rendered.context;
  assert.equal(Object.values(size.components).reduce((sum, value) => sum + value, 0), rendered.prompt.length);
  assert.equal(Object.values(size.conversation_subsets).reduce((sum, value) => sum + value, 0), size.components.conversation);
  assert.equal(size.tools_subsets.catalog + size.tools_subsets.separators + size.tools_subsets.heading + size.tools_subsets.empty_catalog_text, size.components.tools);
  assert.equal(size.unit, "utf16_code_units");
  assert.equal(size.image_count, 1);
  assert.equal(size.tool_count, 0);
  assert.ok(!JSON.stringify(size).includes(secret) && !JSON.stringify(size).includes("aGk="));
  assert.ok(rendered.prompt.includes(secret) && rendered.prompt.includes("Current policy.") && !rendered.prompt.includes("Old policy."));
  assert.deepEqual(render(messages).prompt, rendered.prompt, "measurement does not rewrite the prompt");
  assert.match(size.limits, /Not tokens or USD/);
});

test("an input past Codex's character limit is a context overflow the harness compacts and retries", async () => {
  const { codexErrorText } = await import("../src/models/codex.ts");
  const { isContextOverflow } = await import("@earendil-works/pi-ai/utils/overflow");
  const raw = new Error('turn/start: turn/start failed: Input exceeds the maximum length of 1048576 characters. (code -32602), data: {"input_error_code":"input_too_large","max_chars":1048576,"actual_chars":1054085}');
  const message = { role: "assistant", content: [], stopReason: "error", errorMessage: codexErrorText(raw), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } as never;
  assert.equal(isContextOverflow(message), true);
  assert.equal(codexErrorText(new Error("network error: stream disconnected")), "Codex CLI: network error: stream disconnected", "other failures keep their text");
});

test("RA-V2-08(a): replyLanguage is controlled by explicit structured option, never systemPrompt regex sniffing", async () => {
  const englishDefault = render([
    { role: "system", content: "Reply in the language of the side question when asked.", timestamp: 1 },
    { role: "user", content: "你好，请总结当前进度。", timestamp: 2 },
  ]);
  assert.ok(englishDefault.context.components.language > 0, "default policy keeps # Language section regardless of systemPrompt wording");
  assert.match(englishDefault.prompt, /# Language\n/);

  const matchUser = render(
    [
      { role: "system", content: "Direct concise answer.", timestamp: 1 },
      { role: "user", content: "你好，请总结当前进度。", timestamp: 2 },
    ],
    undefined,
    { replyLanguage: "match_user" },
  );
  assert.equal(matchUser.context.components.language, 0, "explicit replyLanguage='match_user' omits English-only override without prompt sniffing");
  assert.doesNotMatch(matchUser.prompt, /# Language\n/);

  // End-to-end through codexProvider with [REPLY_LANGUAGE]: "match_user" symbol option
  process.env.CODEX_MODE = "ok";
  process.env.CODEX_REPLY = JSON.stringify({ message: "目前进度正常，没有阻塞。" });
  const { models, model } = setup();
  const res = await models.completeSimple(
    model,
    { systemPrompt: "Brief side answer.", messages: [{ role: "user", content: "当前状态如何？", timestamp: Date.now() }] },
    { [REPLY_LANGUAGE]: "match_user" } as never,
  );
  assert.equal(res.stopReason, "stop");
  const recorded = JSON.parse(await readFile(process.env.CODEX_RECORD!, "utf8")) as { prompt: string };
  assert.doesNotMatch(recorded.prompt, /# Language\n/, "structured [REPLY_LANGUAGE]='match_user' reaches codexProvider without regex sniffing");
});

test("selectStructuredAgentReply never lets a trailing empty JSON item swallow an earlier tool_calls reply, and empty content triggers single bounded recovery", async () => {
  const realToolReply = JSON.stringify({ message: "", tool_calls: [{ name: "forge_plugin_draft", arguments: { name: "checker" } }] });
  const emptyTrailing = JSON.stringify({ message: "", tool_calls: [] });
  const picked = selectStructuredAgentReply([
    { type: "reasoning", text: "thinking" },
    { type: "agentMessage", text: realToolReply },
    { type: "agentMessage", text: emptyTrailing },
  ]);
  assert.equal(picked, realToolReply, "trailing empty structured reply must not overwrite populated tool_calls");

  const textReply = JSON.stringify({ message: "Ready.", tool_calls: [] });
  assert.equal(
    selectStructuredAgentReply([
      { type: "agentMessage", text: textReply },
      { type: "agentMessage", text: emptyTrailing },
    ]),
    textReply,
    "trailing empty structured reply must not overwrite populated message",
  );

  // End-to-end empty reply triggers single bounded recovery instead of persisting content: []
  process.env.CODEX_MODE = "ok";
  process.env.CODEX_REPLY = emptyTrailing;
  process.env.CODEX_REPLY_AGAIN = JSON.stringify({ message: "Recovered reply.", tool_calls: [] });
  try {
    const { models, model } = setup();
    const recovered = await models.completeSimple(model, context, { sessionId: "conv-empty-recover" });
    assert.equal(recovered.stopReason, "stop");
    assert.deepEqual(recovered.content, [{ type: "text", text: "Recovered reply." }]);

    // Persistent empty reply after recovery fails cleanly as retryable server error (never silent content: [])
    process.env.CODEX_REPLY_AGAIN = emptyTrailing;
    const failed = await models.completeSimple(model, context, { sessionId: "conv-empty-fail" });
    assert.equal(failed.stopReason, "error");
    assert.match(failed.errorMessage ?? "", /empty content after recovery/i);
    assert.ok(isRetryableAssistantError(failed), "empty content after recovery is retryable");
  } finally {
    delete process.env.CODEX_REPLY_AGAIN;
  }
});


test("W3-REV2-CODEX: all 8 forge.ts tell() prompts skipped, 1-char CJK confirmations honored, chronological reply selection, and codexDiagnostics()", async () => {
  const { codexDiagnostics, lastUserMessageText, replyHasLanguageDrift, userWroteOtherLanguage } = await import("../src/models/codex.ts");

  // 1) All 8 forge.ts tell() English prompts must be skipped so ZH user conversation stays ZH
  const forgePrompts = [
    "Published Alpha-Researcher.",
    "Published the agent Alpha-Researcher.",
    "Installed the plugin dividend-yield-checker.",
    "I approved this draft and saved it.",
    "I chose option 2 (Keep existing local version).",
    "Please revise the draft: tighten the risk constraints.",
    "The smoke check finished cleanly.",
    "I cancelled the draft.",
  ];
  for (const synthetic of forgePrompts) {
    const msgs: Message[] = [
      { role: "user", content: "请帮我创建一个中文因子研究智能体", timestamp: 1 },
      { role: "assistant", content: [{ type: "text", text: "好的，已准备草稿。" }], api: "codex-cli", provider: "codex", model: "gpt-5-pro", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 2 },
      { role: "user", content: synthetic, timestamp: 3 },
    ];
    const resolvedUser = lastUserMessageText(msgs);
    assert.equal(resolvedUser, "请帮我创建一个中文因子研究智能体", `Synthetic prompt "${synthetic}" must be skipped`);
    assert.equal(
      replyHasLanguageDrift("Done! Your agent has been published.", resolvedUser, "match_user"),
      "to_english",
      `English reply after synthetic prompt "${synthetic}" must be caught as wrong language for ZH user`,
    );
  }

  // 2) Single-character CJK confirmations ("好" / "是" / "行" / "对") count as ZH
  for (const shortZh of ["好", "是", "行", "对"]) {
    assert.equal(userWroteOtherLanguage(shortZh), true, `1-char CJK confirmation "${shortZh}" must be recognized as non-Latin`);
    assert.equal(
      replyHasLanguageDrift("Sure, I will proceed with the plan in English now.", shortZh, "match_user"),
      "to_english",
      `1-char CJK confirmation "${shortZh}" must detect English reply as wrong language`,
    );
  }

  // 3) selectStructuredAgentReply preserves chronological turn priority (latest valid structured reply wins)
  const picked = selectStructuredAgentReply([
    { type: "agentMessage", text: JSON.stringify({ message: "Earlier tool-step reply", tool_calls: [{ name: "workspace_overview", arguments: "{}" }] }) },
    { type: "agentMessage", text: JSON.stringify({ message: "Final concise answer", tool_calls: [] }) },
  ]);
  assert.ok(picked, "selectStructuredAgentReply returns latest structured reply");
  assert.equal((JSON.parse(picked!) as { message?: string }).message, "Final concise answer");

  // 4) codexDiagnostics() reports structured binary_missing / auth_missing / ready state
  const diag = codexDiagnostics();
  assert.ok(["ready", "binary_missing", "auth_missing"].includes(diag.reason));
  assert.equal(typeof diag.authPath, "string");
});

test("selectStructuredAgentReply preserves unexecuted RAQS tool_calls across 2-segment and 4-segment turns without leaking pre-internal-tool calls", () => {
  // 2-segment single turn (exact gpt-5 live Call #2 pattern): commentary emits find + plan_set, final_answer emits summary with tool_calls: []
  const twoSeg = selectStructuredAgentReply([
    { type: "reasoning", text: "planning" },
    {
      type: "agentMessage",
      text: JSON.stringify({
        message: "",
        tool_calls: [
          { name: "find", arguments: { query: "backtest_run" } },
          { name: "plan_set", arguments: { template: "quant_ic", goal: "CSI 500 Quant IC" } },
        ],
      }),
    },
    {
      type: "agentMessage",
      text: JSON.stringify({
        message: "已检索并加载回测执行能力，并创建标准六步计划，等待你确认后再启动执行。",
        tool_calls: [],
      }),
    },
  ]);
  const parsedTwo = JSON.parse(twoSeg!) as { message: string; tool_calls: { name: string; arguments: Record<string, unknown> }[] };
  assert.equal(parsedTwo.message, "已检索并加载回测执行能力，并创建标准六步计划，等待你确认后再启动执行。");
  assert.deepEqual(
    parsedTwo.tool_calls.map((c) => c.name),
    ["find", "plan_set"],
    "trailing summary segment with tool_calls: [] must NEVER drop unexecuted RAQS tool_calls",
  );

  // 4-segment single turn (exact gpt-5 live Call #4 pattern): prose + find + plan_set + repeated echo + summary
  const fourSeg = selectStructuredAgentReply([
    { type: "agentMessage", text: "Preparing tools..." },
    { type: "agentMessage", text: JSON.stringify({ message: "", tool_calls: [{ name: "find", arguments: { query: "backtest_run" } }] }) },
    {
      type: "agentMessage",
      text: JSON.stringify({
        message: "",
        tool_calls: [
          { name: "find", arguments: { query: "backtest_run" } },
          { name: "plan_set", arguments: { template: "quant_ic", goal: "CSI 500 Quant IC" } },
        ],
      }),
    },
    { type: "agentMessage", text: JSON.stringify({ message: "计划已创建。", tool_calls: [] }) },
  ]);
  const parsedFour = JSON.parse(fourSeg!) as { message: string; tool_calls: { name: string }[] };
  assert.equal(parsedFour.message, "计划已创建。");
  assert.deepEqual(
    parsedFour.tool_calls.map((c) => c.name),
    ["find", "plan_set"],
    "4-segment turn preserves all distinct unexecuted tool_calls in order and deduplicates cross-segment echoes",
  );

  // 2-segment Flow 2 smoke trial pattern (Wire Call #9): skill_read followed by trailing text segment with tool_calls: []
  const skillSeg = selectStructuredAgentReply([
    { type: "agentMessage", text: JSON.stringify({ message: "", tool_calls: [{ name: "skill_read", arguments: { name: "dividend-yield-check" } }] }) },
    { type: "agentMessage", text: JSON.stringify({ message: "正在核对股息率技能清单。", tool_calls: [] }) },
  ]);
  const parsedSkill = JSON.parse(skillSeg!) as { message: string; tool_calls: { name: string }[] };
  assert.equal(parsedSkill.message, "正在核对股息率技能清单。");
  assert.deepEqual(parsedSkill.tool_calls.map((c) => c.name), ["skill_read"]);

  // When a real Codex-internal tool item executed between earlier tool_calls and final_answer, earlier tool_calls MUST NOT carry over
  const afterInternal = selectStructuredAgentReply([
    { type: "agentMessage", text: JSON.stringify({ message: "", tool_calls: [{ name: "stale_pre_tool", arguments: {} }] }) },
    { type: "commandExecution" },
    { type: "agentMessage", text: JSON.stringify({ message: "Final answer after internal step.", tool_calls: [] }) },
  ]);
  const parsedAfter = JSON.parse(afterInternal!) as { message: string; tool_calls: unknown[] };
  assert.equal(parsedAfter.message, "Final answer after internal step.");
  assert.deepEqual(parsedAfter.tool_calls, []);
});

test("replyHasLanguageDrift accepts short ZH confirmations containing English TitleCase asset names/identifiers while catching real English prose drift", async () => {
  const { replyHasLanguageDrift } = await import("../src/models/codex.ts");
  const zhUser = "请帮我发布这个插件并确认安装状态";
  // Positive: short Chinese confirmations naming English TitleCase assets or kebab identifiers must NOT trigger false retries (Wire #18 & #34)
  assert.equal(replyHasLanguageDrift("插件已成功安装：Dividend Yield Sanity Checker。", zhUser, "match_user"), null);
  assert.equal(replyHasLanguageDrift("Report Evidence Checker 已发布。", zhUser, "match_user"), null);
  assert.equal(replyHasLanguageDrift("已安装 `plugin-dividend-yield-sanity-checker`。", zhUser, "match_user"), null);
  // Negative: genuine English prose or mixed Chinese + English prose still flagged as "to_english"
  assert.equal(replyHasLanguageDrift("Dividend Yield Sanity Checker has been installed and published.", zhUser, "match_user"), "to_english");
  assert.equal(replyHasLanguageDrift("已发布 Dividend Yield Sanity Checker, and we have verified every single test case cleanly.", zhUser, "match_user"), "to_english");
});
