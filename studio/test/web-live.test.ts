// §67 on a real model: a question only the web answers now, asked in Chinese, with the local SearXNG and Jina Reader.
// Skipped unless RAQS_LIVE_ROOT names a fresh clone of sse50-ui whose settings.json names gpt-5-nano for every role. Writes
// <root>/live-out/web.json: the turn's calls and words, and the web snapshots the Library now holds, for reading.
//
//   RAQS_LIVE_ROOT=… node --test --test-timeout=3600000 test/web-live.test.ts

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createStudioModels, parseModelChoice } from "../src/models/index.ts";
import { Studio } from "../src/studio.ts";
import { PROFILE, PROJECT, PYTHON, QUIET_SWITCHES } from "./support.ts";

const ROOT = process.env.RAQS_LIVE_ROOT;
const MODEL = parseModelChoice(process.env.RAQS_LIVE_MODEL ?? "codex/gpt-5-nano:high");
const REQUEST = process.env.RAQS_WEB_REQUEST ?? "2023年A股的股票交易印花税是怎么调整的？从哪天开始生效？请联网查一下，给出来源。";

test("a question only the web answers, on a real model", { skip: !ROOT }, async () => {
  const models = createStudioModels(join(ROOT!, "credentials.json"));
  const studio = await Studio.open({ projectDir: PROJECT, root: ROOT!, python: PYTHON, profile: PROFILE, credentials: join(ROOT!, "credentials.json"), switches: QUIET_SWITCHES, model: MODEL, models });
  try {
    const { id } = await studio.conversations.create();
    const started = Date.now();
    await studio.conversations.send(id, REQUEST);
    const conversation = await studio.conversations.conversation(id);
    const until = Date.now() + 30 * 60_000;
    for (let count = -1; Date.now() < until; ) {
      await Promise.race([studio.harness.waitForIdle(BG), delay(5 * 60_000)]);
      await delay(60_000);
      const now = (await conversation.context(BG)).messages.length;
      if (now === count) break;
      count = now;
    }
    const messages = (await conversation.context(BG)).messages;
    const turn = messages.flatMap((message) =>
      message.role === "assistant"
        ? message.content.flatMap((block) => (block.type === "text" ? [`ASSISTANT: ${block.text}`] : block.type === "toolCall" ? [`CALL ${block.name} ${JSON.stringify(block.arguments).slice(0, 400)}`] : []))
        : message.role === "toolResult"
          ? [`RESULT ${message.toolName}${message.isError ? " (error)" : ""}: ${message.content.map((part) => (part.type === "text" ? part.text : "")).join("").slice(0, 1500)}`]
          : message.role === "user"
            ? [`USER: ${typeof message.content === "string" ? message.content : message.content.map((part) => (part.type === "text" ? part.text : "")).join("")}`]
            : [],
    );
    await mkdir(join(ROOT!, "live-out"), { recursive: true });
    await writeFile(join(ROOT!, "live-out", "web.json"), JSON.stringify({ seconds: Math.round((Date.now() - started) / 1000), turn }, null, 2));
  } finally {
    await studio.close();
  }
});
