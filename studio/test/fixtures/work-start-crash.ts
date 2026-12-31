// Controlled child only: an external test owns its unique root and kills it after a real Engine begin.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { BindingDoc, conversationId } from "../../src/agent/documents.ts";
import { EngineClient, type JsonObject } from "../../src/engine/client.ts";
import { Studio } from "../../src/studio.ts";
import { RESEARCHER } from "../../src/strategies/researcher.ts";
import { call, say, scriptedModels, PROJECT, PROFILE, PYTHON, QUIET_SWITCHES } from "../support.ts";

export type CrashConfig = { root: string; socket: string; mode: "agent" | "round" | "ui" | "committed"; parent?: string; draft?: string; request?: JsonObject; round?: string; line?: string };

export async function openRecoveryStudio(config: CrashConfig, holdUnit = false): Promise<Studio> {
  const models = scriptedModels(({ messages, last, text }) => {
    const unit = JSON.stringify(messages.filter(message => message.role === "system")).includes("You run one admitted quantitative study");
    if (unit) {
      if (holdUnit) return new Promise<ReturnType<typeof say>>(() => { setInterval(() => {}, 60_000); });
      if (last.role === "user") return call("data_describe", {});
      if (last.role === "toolResult" && last.toolName === "data_describe") {
        const result = JSON.parse(text) as { evidence_ref: string };
        return call("study_finish", { summary: "Read admitted data; no numerical result claimed.", evidence: [result.evidence_ref], report: { verdict: "Data inspected.", findings: ["The admitted data description was read."], limitations: ["No numerical measurement."], next_steps: [] } });
      }
      return say("Data inspected; no numerical performance claimed.");
    }
    if (last.role === "user" && !text.includes("[Work unit")) return call("work_start", { title: "Recovery boundary", objective: "Inspect admitted data without numerical measurements.", research: true, study_draft: config.draft! });
    return say("Recorded outcome received.");
  });
  return Studio.open({ projectDir: PROJECT, root: join(config.root, "studio"), python: PYTHON, profile: PROFILE, credentials: join(config.root, "credentials.json"), model: { provider: "faux", modelId: "faux-1", thinking: "off" }, models, engine: new EngineClient(config.socket), switches: { ...QUIET_SWITCHES, tool_loading: "full" } });
}

async function crashChild(configPath: string) {
  const config = JSON.parse(readFileSync(configPath, "utf8")) as CrashConfig;
  assert.equal(resolve(configPath), join(resolve(config.root), "child.json"));
  assert.match(config.root, /workrestore15-/);
  const studio = await openRecoveryStudio(config, config.mode === "committed");
  const parent = await studio.conversations.create("Controlled hard-crash boundary");
  config.parent = parent.id;
  const data = await studio.engine.call("data.prepare_example", { professional: true }, { kind: "workspace" }, "workrestore/data", {}) as { id: string };
  if (config.mode === "round") {
    const draft = await studio.engine.call("improvement.draft", { question: "Controlled recovery of automatic research dispatch.", dataset: data.id, ideas: [{ name: "controlled", expression: "$close/Ref($close,5)-1" }] }, { kind: "workspace" }, "workrestore/line", {}) as { request: JsonObject };
    const line = await studio.engine.startQuestion(draft.request);
    config.line = line.strategy;
    const round = await studio.engine.claimRound(line.strategy);
    config.round = round.id;
  }
  const draft = await studio.engine.call("study.draft", { objective: "Inspect admitted data without numerical measurements.", ...(config.round ? { round: config.round } : { dataset: data.id, auto_fields: [], budget: { experiments: 0 } }) }, { kind: "workspace" }, "workrestore/draft", {}) as { draft_id: string; request: JsonObject };
  config.draft = draft.draft_id;
  config.request = draft.request;
  writeFileSync(configPath, JSON.stringify(config, null, 2));
  const begin = studio.engine.begin.bind(studio.engine);
  if (config.mode === "committed") {
    const tool = studio.extensions.find("work")!.tools!.find(tool => tool.name === "work_start")!;
    const execute = tool.execute.bind(tool);
    Object.assign(tool, { execute: async (args: JsonObject, api: ToolExecutionApi, context: Context) => {
      const result = await execute(args, api, context);
      await studio.extensions.facts.flush();
      const detail = result.details as { unit: string; conversation: string; study_id: string };
      const binding = await studio.harness.snapshot(BindingDoc, conversationId(detail.conversation)!, BG);
      writeFileSync(join(config.root, "admitted.json"), JSON.stringify({ pid: process.pid, root: config.root, study: detail.study_id, parent: config.parent, conversation: detail.conversation, binding, mode: config.mode }, null, 2));
      await new Promise<void>(() => { setInterval(() => {}, 60_000); });
      return result;
    } });
  } else studio.engine.begin = async (id, runtime) => {
    const result = await begin(id, runtime);
    // No close/catch compensation: the test proves this child and its unique root, then SIGKILLs it.
    writeFileSync(join(config.root, "admitted.json"), JSON.stringify({ pid: process.pid, root: config.root, study: id, parent: config.parent, mode: config.mode, round: config.round ?? null, runtime }, null, 2));
    await new Promise<void>(() => { setInterval(() => {}, 60_000); });
    return result;
  };
  if (config.mode === "ui") {
    await studio.extensions.work.start(studio.harness, await studio.conversations.conversation(parent.id), "same-reviewed-draft", { title: "Recovery boundary", mode: "research", objective: "Inspect admitted data without numerical measurements.", study_request: config.request }, BG);
  } else if (config.round) {
    const brief = await studio.engine.roundBrief(config.round);
    await studio.conversations.startRound(parent.id, { round: config.round, number: 1, text: brief.summary, handoff: brief.handoff, agent: RESEARCHER });
    await studio.engine.roundDispatched(config.round);
  } else {
    await studio.conversations.send(parent.id, "Start controlled recovery study.", { requestId: "workrestore-original-message" });
  }
}

if (process.argv[2] && resolve(process.argv[1]!) === resolve(import.meta.filename)) await crashChild(process.argv[2]);
