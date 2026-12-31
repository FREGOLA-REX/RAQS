// A stand-in Codex CLI for tests of the Codex provider (platform design §185): `app-server` speaks the protocol's JSON
// lines and streams CODEX_REPLY in pieces every CODEX_DELTA_MS (5 by default); `exec` replies whole. Each records what it
// was given under CODEX_RECORD. CODEX_MODE picks a failure: no-server, no-thread, hang, fail-turn.

import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** A stand-in Codex CLI. `app-server` speaks the protocol's JSON lines and streams REPLY in pieces; `exec` replies whole,
 * as the exec stand-in of codex.test.ts does. Each records what it was given. */
export const STAND_IN = `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
const args = process.argv.slice(2);
const record = (name, value) => fs.writeFileSync(process.env.CODEX_RECORD + "." + name, JSON.stringify(value));
if (args[0] === "debug") { console.log(JSON.stringify({ models: [{ slug: "gpt-5-pro" }] })); process.exit(0); }
if (args[0] === "exec") {
  let prompt = "";
  process.stdin.on("data", (chunk) => (prompt += chunk));
  process.stdin.on("end", () => {
    record("exec", { args, prompt });
    fs.writeFileSync(args[args.indexOf("-o") + 1], process.env.CODEX_REPLY);
    console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 900, cached_input_tokens: 0, output_tokens: 20, reasoning_output_tokens: 0 } }));
  });
  return;
}
// app-server
record("server-args", args);
if (process.env.CODEX_MODE === "no-server") { process.stderr.write("unknown command app-server"); process.exit(2); }
const send = (...messages) => process.stdout.write(messages.map(message => JSON.stringify(message)).join("\\n") + "\\n");
let turns = 0;
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    if (process.env.CODEX_MODE === "startup-hang") return;
    return send({ id: message.id, result: { userAgent: "stand-in" } });
  }
  if (message.method === "initialized") return;
  if (message.method === "config/read") return send({ id: message.id, result: { config: { mcp_servers: { repl: {}, docs: {} } }, layers: [{ name: { type: "user" }, config: { model: "x", notify: [], model_context_window: 1 } }] } });
  if (message.method === "thread/start") {
    record("thread", message.params);
    if (process.env.CODEX_MODE === "no-thread") return send({ id: message.id, error: { message: "unknown field ephemeral" } });
    return send({ id: message.id, result: { thread: { id: "thread-1" } } });
  }
  if (message.method === "turn/start") {
    turns += 1;
    record("turn", message.params);
    const acknowledged = { id: message.id, result: { turn: { id: "turn-1" } } };
    if (process.env.CODEX_MODE === "error-idle-hang") {
      return send(acknowledged,
        { method: "error", params: { willRetry: false, error: { message: "stream disconnected before completion" } } },
        { method: "thread/status/changed", params: { status: { type: "idle" } } });
    }
    send(acknowledged);
    if (process.env.CODEX_MODE === "hang") return;
    if (process.env.CODEX_MODE === "system-error") {
      send({ method: "error", params: { willRetry: false, error: { message: "stream disconnected before completion" } } });
      return send({ method: "thread/status/changed", params: { status: { type: "systemError" } } });
    }
    const again = message.params.input[0].text.includes("# Language, again");
    const reply = again && process.env.CODEX_REPLY_AGAIN ? process.env.CODEX_REPLY_AGAIN : process.env.CODEX_REPLY;
    send({ method: "item/completed", params: { item: { type: "userMessage" } } });
    const pieces = reply.match(/[\\s\\S]{1,7}/g);
    let index = 0;
    const tick = setInterval(() => {
      if (index < pieces.length) return send({ method: "item/agentMessage/delta", params: { delta: pieces[index++] } });
      clearInterval(tick);
      if (process.env.CODEX_MODE === "fail-turn") return send({ method: "turn/completed", params: { turn: { status: "failed", error: { message: "stream disconnected before completion" } } } });
      send({ method: "item/completed", params: { item: { type: "agentMessage", text: reply } } });
      send({ method: "thread/tokenUsage/updated", params: { tokenUsage: { total: { inputTokens: 1300, cachedInputTokens: 300, cacheWriteInputTokens: 0, outputTokens: 40, reasoningOutputTokens: 5 } } } });
      send({ method: "turn/completed", params: { turn: { status: "completed", error: null } } });
    }, Number(process.env.CODEX_DELTA_MS || 5));
  }
});
`;

/** Write the stand-in into `directory` as `codex`, executable, and return its path. */
export async function installCodexStandIn(directory: string): Promise<string> {
  const path = join(directory, "codex");
  await writeFile(path, STAND_IN);
  await chmod(path, 0o755);
  return path;
}
