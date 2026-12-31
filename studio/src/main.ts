// Start the local platform: quant engine, agent plane and web gateway. Loopback only.
//
//   node src/main.ts [--root DIR] [--port N] [--model provider/model:thinking] [--switch name=value]... [--planner off]
//
// Switches (platform design §61.7) default to the product's state; a workspace keeps its own in its runtime control
// (the Settings page, /api/runtime, or `node src/control.ts`), and --switch overrides one for this process. --planner off is --switch planner=off, kept for D1's drivers.
//
// Credentials are pi's auth.json (shared with the pi CLI) unless RAQS_CREDENTIALS names another file.
// RAQS_LOCAL_MODELS names a local OpenAI-compatible server by its /v1 URL (llama-server's http://127.0.0.1:8080/v1);
// its models are then the provider "local", e.g. --model local/<model id>:high (§233).
// Voice input (§240) uses a local CrispASR server: RAQS_ASR_BIN names its executable and RAQS_ASR_MODEL its GGUF model;
// both default to what studio/scripts/install-asr.sh puts in ~/.local/share/raqs/asr.

import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { startGateway } from "./http/server.ts";
import { errorFields, logger } from "./log.ts";
import { assertRegisteredModel, createStudioModels, parseModelChoice } from "./models/index.ts";
import { readLocalServer } from "./models/local.ts";
import { parseSwitchArgs } from "./runtime/control.ts";
import { Studio } from "./studio.ts";

const log = logger("main");
const project = resolve(import.meta.dirname, "..", "..");

const { values } = parseArgs({
  options: {
    root: { type: "string", default: join(project, ".raqs-studio") },
    port: { type: "string", default: "8780" },
    model: { type: "string", default: "openai/gpt-5:high" },
    switch: { type: "string", multiple: true, default: [] },
    planner: { type: "string" },
  },
});

const asr = join(homedir(), ".local", "share", "raqs", "asr");
const credentials = process.env.RAQS_CREDENTIALS ?? join(homedir(), ".pi", "agent", "auth.json");
const local = process.env.RAQS_LOCAL_MODELS ? await readLocalServer(process.env.RAQS_LOCAL_MODELS) : undefined;
if (local) log.info("local model server", { url: local.baseUrl, models: local.models.map((model) => model.id), slots: local.slots });
const startupModel = parseModelChoice(values.model!);
const studioModels = createStudioModels(credentials, local);
// RAQS-U02: Fail fast on invalid/unregistered CLI --model instead of accepting conversations that stall silently with no_model.
assertRegisteredModel(studioModels, startupModel);
const studio = await Studio.open({
  projectDir: project,
  root: resolve(values.root!),
  python: process.env.RAQS_PYTHON ?? join(project, ".venv", "bin", "python"),
  profile: join(project, "profiles", "local.json"),
  credentials,
  models: studioModels,
  switches: { ...(values.planner ? { planner: values.planner } : {}), ...parseSwitchArgs(values.switch ?? []) },
  model: startupModel,
  enableDefaultTrialConnectorAdapters: true,
  transcription: {
    binary: process.env.RAQS_ASR_BIN ?? join(asr, "crispasr-linux-x86_64", "crispasr"),
    model: process.env.RAQS_ASR_MODEL ?? join(asr, "cohere-transcribe-2-nano-q8_0.gguf"),
  },
});
log.info(studio.transcriber.available ? "voice input ready" : "voice input unavailable: no local speech-to-text server installed");
const gateway = await startGateway(studio, { port: Number(values.port), webRoot: join(project, "studio", "web", "dist") });

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  log.info("shutting down", { signal });
  try {
    await gateway.close();
    await studio.close();
  } catch (error) {
    log.error("shutdown failed", errorFields(error));
    process.exitCode = 1;
  }
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
