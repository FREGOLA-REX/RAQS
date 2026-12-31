// A local OpenAI-compatible server as the provider "local" (§233), against a stand-in llama-server: its models, slots
// and per-slot context are read at start; requests queue beyond its slots; tool schemas reach it without length bounds it
// cannot build a grammar from; a refusal ends the reply as a model error; model choices may name ids with a colon.

import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { Type } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { parseModelChoice } from "../src/models/index.ts";
import { grammarSafe, localProvider, readLocalServer } from "../src/models/local.ts";

const MODEL = "unsloth/Qwen3.8-27B-GGUF:Q4_K_M";
type Stand = { props: "llama" | "none"; fail?: boolean; inFlight: number; most: number; bodies: Record<string, unknown>[]; ctx?: number; delayMs: number };
const stand: Stand = { props: "llama", inFlight: 0, most: 0, bodies: [], delayMs: 60 };
let server: Server;
let base: string;

async function body(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

before(async () => {
  server = createServer(async (request, response) => {
    if (request.url === "/v1/models") {
      response.end(JSON.stringify({ data: [{ id: MODEL, meta: stand.ctx === undefined ? { n_ctx: 32768 } : {} }] }));
      return;
    }
    if (request.url === "/props") {
      if (stand.props === "none") { response.writeHead(404).end(); return; }
      response.end(JSON.stringify({ total_slots: 1, default_generation_settings: { n_ctx: 16384 } }));
      return;
    }
    const sent = JSON.parse(await body(request)) as Record<string, unknown>;
    stand.bodies.push(sent);
    if (stand.fail) {
      response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: 400, message: "Failed to initialize samplers: failed to parse grammar" } }));
      return;
    }
    stand.inFlight++;
    stand.most = Math.max(stand.most, stand.inFlight);
    await new Promise((resolve) => setTimeout(resolve, stand.delayMs));
    response.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (delta: object, finish: string | null, usage?: object) => `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", model: MODEL, choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`;
    response.write(chunk({ role: "assistant", content: "ok" }, null));
    response.write(chunk({}, "stop", { prompt_tokens: 12, completion_tokens: 1, total_tokens: 13 }));
    response.end("data: [DONE]\n\n");
    stand.inFlight--;
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});

after(() => server.close());

const context = {
  systemPrompt: "You are the research copilot.",
  messages: [{ role: "user" as const, content: "Describe the dataset.", timestamp: 1 }],
  tools: [{
    name: "data_describe",
    description: "Describe a dataset.",
    parameters: Type.Object({ dataset: Type.String({ minLength: 1 }), symbols: Type.Optional(Type.Array(Type.String(), { minItems: 1, maxItems: 5000 })), dates: Type.Optional(Type.Array(Type.String(), { maxItems: 60 })) }),
  }],
};

test("the server's models, slots and per-slot context are read at start; a server without /props serves one at a time", async () => {
  stand.props = "llama";
  assert.deepEqual(await readLocalServer(`${base}/`), { baseUrl: base, models: [{ id: MODEL, contextWindow: 16384 }], slots: 1 });
  stand.props = "none";
  assert.deepEqual(await readLocalServer(base), { baseUrl: base, models: [{ id: MODEL, contextWindow: 32768 }], slots: 1 });
  // A model whose context window is reported nowhere is refused, not guessed.
  stand.ctx = 0;
  await assert.rejects(readLocalServer(base), /does not report the context window/);
  delete stand.ctx;
  stand.props = "llama";
  // A server that is not there is named in the error.
  await assert.rejects(readLocalServer("http://127.0.0.1:9/v1"), /local server at http:\/\/127\.0\.0\.1:9\/v1 could not be reached/);
});

test("a request stopped while it waits for the slot ends at once as aborted, and is never sent", async () => {
  const models = createModels();
  models.setProvider(localProvider(await readLocalServer(base)));
  const model = models.getModel("local", MODEL)!;
  stand.bodies.length = 0;
  stand.delayMs = 400;
  const stop = new AbortController();
  const first = models.completeSimple(model, context);
  const waiting = models.completeSimple(model, context, { signal: stop.signal });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const stoppedAt = Date.now();
  stop.abort();
  const stopped = await waiting;
  assert.equal(stopped.stopReason, "aborted");
  assert.ok(Date.now() - stoppedAt < 200, "it did not wait for the request ahead of it");
  assert.equal((await first).stopReason, "stop");
  assert.equal(stand.bodies.length, 1, "only the first request reached the server");
  // The slot is free for the next one.
  assert.equal((await models.completeSimple(model, context)).stopReason, "stop");
  stand.delayMs = 60;
});

test("a request reaches the server, the reply streams back, and requests beyond its slots queue", async () => {
  const models = createModels();
  models.setProvider(localProvider(await readLocalServer(base)));
  const model = models.getModel("local", MODEL)!;
  assert.equal(model.contextWindow, 16384);
  assert.equal(model.maxTokens, 4096);
  assert.ok(await models.checkAuth("local"), "nothing to sign in to");
  stand.bodies.length = 0;
  stand.most = 0;
  const [first, second] = await Promise.all([models.completeSimple(model, context, { reasoning: "high" }), models.completeSimple(model, context)]);
  assert.deepEqual([first.stopReason, second.stopReason], ["stop", "stop"]);
  assert.deepEqual(first.content, [{ type: "text", text: "ok" }]);
  assert.equal(first.usage.input, 12);
  assert.equal(stand.most, 1, "one slot: the second request waited for the first");
  // Thinking follows the request's reasoning, through the chat template.
  assert.deepEqual(stand.bodies.map((sent) => (sent.chat_template_kwargs as { enable_thinking?: boolean } | undefined)?.enable_thinking), [true, false]);
});

test("tool schemas reach the server without length bounds above the grammar bound; smaller bounds stay", async () => {
  const models = createModels();
  models.setProvider(localProvider(await readLocalServer(base)));
  stand.bodies.length = 0;
  await models.completeSimple(models.getModel("local", MODEL)!, context);
  const parameters = (stand.bodies[0]!.tools as { function: { parameters: { properties: Record<string, Record<string, unknown>> } } }[])[0]!.function.parameters;
  assert.equal(parameters.properties.symbols!.maxItems, undefined);
  assert.equal(parameters.properties.symbols!.minItems, 1);
  assert.equal(parameters.properties.dates!.maxItems, 60);
  assert.equal(parameters.properties.dataset!.minLength, 1);
  // The rule itself: nested schemas, arrays of schemas, and every other key untouched.
  assert.deepEqual(
    grammarSafe({ type: "object", properties: { a: { type: "string", maxLength: 20000, pattern: "^x" }, b: { anyOf: [{ type: "array", maxItems: 101 }, { type: "array", maxItems: 100 }] } }, required: ["a"] }),
    { type: "object", properties: { a: { type: "string", pattern: "^x" }, b: { anyOf: [{ type: "array" }, { type: "array", maxItems: 100 }] } }, required: ["a"] },
  );
});

test("a refusal ends the reply as a model error and frees the slot", async () => {
  const models = createModels();
  models.setProvider(localProvider(await readLocalServer(base)));
  const model = models.getModel("local", MODEL)!;
  stand.fail = true;
  const refused = await models.completeSimple(model, context);
  assert.equal(refused.stopReason, "error");
  assert.match(refused.errorMessage ?? "", /400|grammar/);
  stand.fail = false;
  assert.equal((await models.completeSimple(model, context)).stopReason, "stop");
  // The provider's queue relies on pi-ai ending a setup failure as an error event, not a throw: called with no key at
  // all, past Models' auth, the reply still ends.
  const provider = localProvider(await readLocalServer(base));
  const bare = await provider.streamSimple(model, normalizeContext(context)).result();
  assert.equal(bare.stopReason, "error");
  assert.match(bare.errorMessage ?? "", /No API key/);
});

test("a model choice may name an id holding a colon; only a thinking level at the end is read as one", () => {
  assert.deepEqual(parseModelChoice(`local/${MODEL}:high`), { provider: "local", modelId: MODEL, thinking: "high" });
  assert.deepEqual(parseModelChoice(`local/${MODEL}`), { provider: "local", modelId: MODEL, thinking: "high" });
  assert.deepEqual(parseModelChoice(`local/${MODEL}:off`), { provider: "local", modelId: MODEL, thinking: "off" });
  assert.deepEqual(parseModelChoice("openai/gpt-5-pro:low"), { provider: "openai", modelId: "gpt-5-pro", thinking: "low" });
  assert.deepEqual(parseModelChoice("codex/gpt-5-nano"), { provider: "codex", modelId: "gpt-5-nano", thinking: "high" });
  assert.throws(() => parseModelChoice("gpt-5-pro:high"), /provider\/model/);
  // Every level pi-ai takes is read as one, from the one list settings, conversations and agents check against too.
  for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) assert.equal(parseModelChoice(`local/${MODEL}:${level}`).thinking, level);
});
