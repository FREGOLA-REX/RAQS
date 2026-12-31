// Shared test support: a real engine in a temporary root and a scripted model.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { chmod, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AssistantMessage, FauxResponseStep, Message } from "@earendil-works/pi-ai";
import type { EngineClient, JsonObject } from "../src/engine/client.ts";
import { createModels, type MutableModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { EngineProcess } from "../src/engine/process.ts";
import { Studio, type StudioOptions } from "../src/studio.ts";
import { RESEARCHER } from "../src/strategies/researcher.ts";
import { PLANNER } from "../src/agent/planner.ts";
import { PLAN_REVIEW } from "../src/agent/review.ts";
import { MAINTAINER } from "../src/agent/maintainer.ts";
import { QUANT_IC_AGENTS } from "../src/agents/quant-ic.ts";
import { catalogNames } from "../src/agent/tiers.ts";
import { ROOT } from "../src/agents/organization.ts";

/** The platform's own agents, beside what a test builds: installed with every Studio, never a test's to retire. */
export const PLATFORM = new Set([RESEARCHER, PLANNER, MAINTAINER, ...QUANT_IC_AGENTS]);

/** Retire the agents a test built, keeping the platform's own: tests in one file share an engine. */
export async function retireTestAgents(studio: Studio): Promise<void> {
  for (const entry of await studio.roster.list()) if (!PLATFORM.has(entry.id)) await studio.engine.retireAsset(entry.id, "test cleanup");
}

export const PROJECT = resolve(import.meta.dirname, "..", "..");
export const PYTHON = process.env.RAQS_TEST_PYTHON ?? join(PROJECT, ".venv", "bin", "python");
/** Databases and evidence can live in a frozen review directory while the engine socket uses the OS temporary directory. */
export const TEST_ROOT = process.env.RAQS_TEST_ROOT ?? tmpdir();
/** The local profile without the retrieval core's models: tests rank lexically, with no model downloaded or loaded
 * (§69). A test of the dense path gives its own embedder. */
export const PROFILE = join(mkdtempSync(join(TEST_ROOT, "raqs-test-profile-")), "local.json");
writeFileSync(PROFILE, JSON.stringify({ ...JSON.parse(readFileSync(join(PROJECT, "profiles", "local.json"), "utf8")), embedding_model: null, rerank_model: null }));

/** `signal` aborts with the turn, as a real provider's request does: a script that holds a turn open ends it then. */
/** `tools` are the tools offered in full now; `scope` adds those the catalog names, loadable with find: what the agent
 * may use (platform design §63). */
export type Script = (request: { messages: readonly Message[]; last: Message; text: string; tools: string[]; scope: string[]; signal?: AbortSignal }) => AssistantMessage | Promise<AssistantMessage>;

/** A scripted model: every request is answered by `script` from the latest non-system message. */
/** A model that answers each request with `script`. The turn-end guard's reading of a conversation's final answer
 * (guard.ts) is answered "comes back to the user" without reaching the script, unless `readsTurnEnds` hands it over;
 * the review of a plan the Planner hands in (review.ts) passes it, unless `reviewsPlans` hands it over. */
/** With tool_loading=tiered (platform design §63, the default), an agent loads a tool its catalog names before calling
 * it. A script's call to such a tool goes through find first, by the tool's exact name, and the call follows once it is
 * loaded, so every script exercises the tiered path as written. `loadsTools: false` sends the call as it is, for a test
 * of what happens to a call made without loading. */
export function scriptedModels(script: Script, { readsTurnEnds = false, loadsTools = true, reviewsPlans = false, reviewsTeams = false }: { readsTurnEnds?: boolean; loadsTools?: boolean; reviewsPlans?: boolean; reviewsTeams?: boolean } = {}): MutableModels {
  const faux = fauxProvider({ tokensPerSecond: 0 });
  // A call held for the finds that load its tools, by each find's call id.
  const held = new Map<string, AssistantMessage>();
  let loads = 0;
  const viaFind = (answer: AssistantMessage, messages: readonly Message[], offered: readonly string[]): AssistantMessage => {
    const named = catalogNames(getCurrentSystemPrompt(messages) ?? "");
    const missing = [...new Set(answer.content.flatMap((block) => (block.type === "toolCall" && !offered.includes(block.name) && named.has(block.name) ? [block.name] : [])))];
    if (!missing.length) return answer;
    const finds = missing.map((name) => fauxToolCall("find", { query: name, kinds: ["tool"], limit: 1 }, { id: `load-${++loads}` }));
    for (const find of finds) held.set(find.id, answer);
    return fauxAssistantMessage(finds, { stopReason: "toolUse" });
  };
  const step: FauxResponseStep = (context, options) => {
    const messages = context.messages as readonly Message[];
    // Private ending reads keep their record tool even when their role prompt differs (for example citation-only).
    if (!readsTurnEnds && getCurrentTools(messages).some((tool) => tool.name === "record_turn_end")) {
      return call("record_turn_end", { ended: "comes_back_to_the_user", why: "scripted test" });
    }
    // A plan the Planner hands in is reviewed (§74): passed, unless the test reads reviews itself.
    if (!reviewsPlans && messages.some((message) => message.role === "system" && typeof message.content === "string" && message.content.includes(PLAN_REVIEW.slice(0, 60)))) {
      return call("record_review", { ok: true, issues: [] });
    }
    const last = messages.findLast((message) => message.role !== "system")!;
    const content = typeof last.content === "string" ? [{ type: "text" as const, text: last.content }] : last.content;
    const text = content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
    // Tools are declared by system messages: added at some point, removed at a later one.
    const offered = new Set<string>();
    for (const message of messages) {
      if (message.role !== "system") continue;
      for (const tool of message.toolsAdded ?? []) offered.add(tool.name);
      for (const tool of message.toolsRemoved ?? []) offered.delete(typeof tool === "string" ? tool : tool.name);
    }
    const tools = [...offered];
    // The finds answered: the held call goes now. A unit's report can arrive beside a find's result, so everything since
    // the last answer is read, not only the latest message.
    const since = messages.slice(messages.findLastIndex((message) => message.role === "assistant") + 1);
    const loaded = since.find((message) => message.role === "toolResult" && held.has(message.toolCallId));
    if (loaded?.role === "toolResult") {
      const answer = held.get(loaded.toolCallId)!;
      for (const [id, waiting] of held) if (waiting === answer) held.delete(id);
      return answer;
    }
    const scope = [...new Set([...tools, ...catalogNames(getCurrentSystemPrompt(messages) ?? "")])];
    const first = messages.find(message => message.role === "user");
    const original = first?.role === "user" && typeof first.content === "string" ? first.content : "";
    let given = text;
    // Existing lifecycle fixtures exercise exact private pages and provide their own verdict where tested.
    if (!reviewsTeams && (tools.includes("record_verification") || tools.includes("record_disagreements") || tools.includes("record_ranking"))) {
      const required = JSON.parse(/^Required originals[^:]*: (\[.*\])$/m.exec(original)?.[1] ?? "[]") as string[];
      const candidates = JSON.parse(/^Eligible candidate entries: (\[.*\])$/m.exec(original)?.[1] ?? "[]") as string[];
      if (tools.includes("record_disagreements")) {
        return call("record_disagreements", { points: [{ question: "Read what supports each fixture's result", entries: candidates, sources: candidates }] });
      }
      const pages = messages.flatMap(message => {
        if (message.role !== "toolResult" || message.toolName !== "read_team_evidence" || message.isError) return [];
        return [JSON.parse((message.content[0] as { text: string }).text) as { id: string; text: string; by?: string; kind?: string; filename?: string; next_offset?: number | null }];
      });
      const nextReads: [string, JsonObject][] = [];
      for (const id of required) {
        const seen = pages.filter(page => page.id === id);
        if (!seen.length) {
          nextReads.push(["read_team_evidence", { entry: id }]);
        } else {
          const lastPage = seen[seen.length - 1]!;
          if (typeof lastPage.next_offset === "number") {
            nextReads.push(["read_team_evidence", { entry: id, offset: lastPage.next_offset }]);
          }
        }
      }
      if (nextReads.length) return calls(...nextReads);
      if (tools.includes("record_verification")) return call("record_verification", { status: "verified", reason: "Fixture read the candidate and its required originals." });
      const index = JSON.parse(original.slice(original.indexOf("evidence index:\n") + "evidence index:\n".length)) as { id: string; refs?: string[] }[];
      given = candidates.map(id => {
        const page = pages.find(item => item.id === id)!;
        const attachments = (index.find(item => item.id === id)?.refs ?? []).flatMap(ref => pages.filter(item => item.id === ref));
        return [`=== ${id} by ${page.by} (${page.kind}) ===`, page.text, ...attachments.map(item => item.text)].join("\n");
      }).join("\n\n");
    }
    const reply = script({ messages, last, text: given, tools, scope, ...(options?.signal ? { signal: options.signal } : {}) });
    return loadsTools ? Promise.resolve(reply).then((answer) => viaFind(answer, messages, tools)) : reply;
  };
  // Enough answers for the longest scenario with its tools loaded through find (§63); a runaway run is stopped by the
  // guard's call limits and the test's timeout, not by running out of answers.
  faux.setResponses(Array.from({ length: 1_000 }, () => step));
  const models = createModels();
  models.setProvider(faux.provider);
  return models;
}

/** What an agent may use: its tools offered in full and those it names to load (tool_loading=tiered, §63). */
export const scopeOf = (agent: { tools: readonly { name: string }[]; deferred: readonly { name: string }[] }): string[] => [...agent.tools, ...agent.deferred].map((tool) => tool.name);

/** A transcript without the loading calls of tool_loading=tiered: each find call and its result, as the work would read
 * with every tool offered in full. */
export function withoutLoads(messages: readonly Message[]): Message[] {
  const loads = new Set(messages.flatMap((message) => (message.role === "assistant" ? message.content.flatMap((block) => (block.type === "toolCall" && block.name === "find" ? [block.id] : [])) : [])));
  return messages.flatMap((message): Message[] => {
    if (message.role === "toolResult") return loads.has(message.toolCallId) ? [] : [message];
    if (message.role !== "assistant") return [message];
    const content = message.content.filter((block) => !(block.type === "toolCall" && loads.has(block.id)));
    return content.length ? [{ ...message, content }] : [];
  });
}

export const call = (name: string, args: JsonObject) =>
  fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
export const say = (text: string) => fauxAssistantMessage([fauxText(text)]);
/** Write a controlled domain loss through the model's placement contract. Stored defects retain node/layer. */
export const recordLoss = (loss: JsonObject) => call("record_loss", { ...loss, defects: ((loss.defects ?? []) as JsonObject[]).map((defect): JsonObject => {
  const { node, layer, ...content } = defect;
  if (typeof node === "string" && node.includes(">")) {
    const [parent, child, extra] = node.split(">");
    if (!parent || !child || extra) throw Error("A controlled handoff needs exactly one parent-child line");
    return { ...content, placement: { kind: "handoff", parent, child } };
  }
  return { ...content, placement: layer === "group" ? { kind: "organization", owner: typeof node === "string" ? node : ROOT } : { kind: "action", ...(typeof node === "string" ? { agent: node } : {}) } };
}) });
/** Several tool calls in one message, which run in parallel. */
export const calls = (...items: [string, JsonObject][]) => fauxAssistantMessage(items.map(([name, args]) => fauxToolCall(name, args)), { stopReason: "toolUse" });

export type Fixture = { root: string; engine: EngineProcess; close(): Promise<void> };

/** Package fixtures use the same interpreter as the engine and leave no temporary archive directory behind. */
export function zipped(files: Record<string, string>): string {
  return execFileSync(PYTHON, ["-c", "import io,json,sys,zipfile\nb=io.BytesIO()\nwith zipfile.ZipFile(b,'w') as z:\n for name,text in json.load(sys.stdin).items(): z.writestr(name,text)\nsys.stdout.buffer.write(b.getvalue())"], { input: JSON.stringify(files) }).toString("base64");
}

const FORBIDDEN_TEMPLATE_SUFFIXES = [".wal", "-wal", ".shm", "-shm", ".sock", ".pid", ".lock", ".tmp"] as const;

function hasForbiddenTemplateSuffix(name: string): boolean {
  const lower = name.toLowerCase();
  return FORBIDDEN_TEMPLATE_SUFFIXES.some((sfx) => lower.endsWith(sfx));
}

/** Fail-closed whitelist cloner for pre-seeded read-only SQLite engine templates (v1.2 §2.3 / EXP-R1-04).
 * Rejects symlinks and any .wal/-wal/.shm/-shm/.sock/.pid/.lock/.tmp artifact, copies files byte-for-byte
 * (zero hardlinks), and asserts `cloned_inodes ∩ template_inodes === ∅`. */
export function cloneCleanTemplateSync(srcDir: string, dstDir: string): { filesCopied: number; inodeOverlap: number } {
  const srcRoot = resolve(srcDir);
  const dstRoot = resolve(dstDir);
  mkdirSync(dstRoot, { recursive: true, mode: 0o700 });
  const templateInodes = new Set<string>();
  const clonedInodes = new Set<string>();
  let filesCopied = 0;

  const walk = (rel: string) => {
    const curSrc = rel ? join(srcRoot, rel) : srcRoot;
    const curDst = rel ? join(dstRoot, rel) : dstRoot;
    for (const entry of readdirSync(curSrc, { withFileTypes: true })) {
      const sp = join(curSrc, entry.name);
      if (entry.isSymbolicLink() || hasForbiddenTemplateSuffix(entry.name)) {
        throw new Error(`Fail-closed template clone refused forbidden artifact/symlink: ${sp}`);
      }
      const nextRel = rel ? join(rel, entry.name) : entry.name;
      if (entry.isDirectory()) {
        mkdirSync(join(curDst, entry.name), { recursive: true, mode: 0o700 });
        walk(nextRel);
      } else if (entry.isFile()) {
        const stSrc = lstatSync(sp);
        templateInodes.add(`${stSrc.dev}:${stSrc.ino}`);
        const tp = join(curDst, entry.name);
        copyFileSync(sp, tp);
        chmodSync(tp, 0o600);
        const stDst = lstatSync(tp);
        clonedInodes.add(`${stDst.dev}:${stDst.ino}`);
        filesCopied++;
      } else {
        throw new Error(`Fail-closed template clone refused non-regular entry: ${sp}`);
      }
    }
  };
  walk("");

  let inodeOverlap = 0;
  for (const key of clonedInodes) {
    if (templateInodes.has(key)) inodeOverlap++;
  }
  if (inodeOverlap > 0) {
    throw new Error(`Template clone violated inode zero-overlap invariant (${inodeOverlap} overlapping inodes)`);
  }
  return { filesCopied, inodeOverlap };
}

/** Pairwise mutual-exclusion inventory guard for intra-file concurrent Studio tests (v1.2 §2.4 / EXP-R1-06). */
export class UniqueResourceInventory {
  private readonly roots = new Set<string>();
  private readonly sockets = new Set<string>();
  private readonly sqlites = new Set<string>();
  private readonly pids = new Set<number>();

  register(tuple: { testId: string; rootDir: string; portOrSock: string; sqlitePath: string; enginePid: number }): void {
    const r = resolve(tuple.rootDir);
    const s = resolve(tuple.portOrSock);
    const q = resolve(tuple.sqlitePath);
    assert.ok(!this.roots.has(r), `Concurrent resource overlap on rootDir for ${tuple.testId}: ${r}`);
    assert.ok(!this.sockets.has(s), `Concurrent resource overlap on portOrSock for ${tuple.testId}: ${s}`);
    assert.ok(!this.sqlites.has(q), `Concurrent resource overlap on sqlitePath for ${tuple.testId}: ${q}`);
    assert.ok(tuple.enginePid > 0 && !this.pids.has(tuple.enginePid), `Concurrent resource overlap on enginePid for ${tuple.testId}: ${tuple.enginePid}`);
    this.roots.add(r);
    this.sockets.add(s);
    this.sqlites.add(q);
    this.pids.add(tuple.enginePid);
  }
}

export async function startEngine(options?: { clean?: boolean }): Promise<Fixture> {
  const root = await mkdtemp(join(TEST_ROOT, "raqs-studio-test-"));
  const templateDir = !options?.clean ? process.env.RAQS_ENGINE_TEMPLATE_DIR?.trim() : "";
  if (templateDir) {
    cloneCleanTemplateSync(templateDir, root);
  }
  const engine = new EngineProcess({ python: PYTHON, projectDir: PROJECT, root, profile: PROFILE });
  await engine.start();
  return {
    root,
    engine,
    async close() {
      await engine.stop();
      // Retained package versions have read-only directories. Only this owned temporary test root is removed;
      // do not follow symlinks into a shared dependency or dataset while preparing its cleanup.
      const writable = async (directory: string): Promise<void> => {
        await chmod(directory, 0o700);
        for (const entry of await readdir(directory, { withFileTypes: true })) {
          if (entry.isDirectory()) await writable(join(directory, entry.name));
        }
      };
      await writable(root);
      await rm(root, { recursive: true, force: true });
    },
  };
}

/** The test harness's baseline (platform design §61): no background loop runs unless a test turns one on, as before the
 * loops became switches. Live drivers open Studio with it too. */
export const QUIET_SWITCHES: Record<string, string> = {
  // Judgments of configurations run in learning's idle rounds (§220); a test that means them opts in.
  cumulative_protection: "off",
  // Package revision (§302) studies and judges in learning's rounds; a test that means it opts in.
  package_revision: "off",
  background_summaries: "off",
  background_reviews: "off",
  background_tracking: "off",
  background_improvement: "off",
  background_learning: "off",
  memory_maintainer: "off",
  memory_backfill: "off",
};

export async function openStudio(fixture: Fixture, models: MutableModels, name = "studio", extra: Partial<StudioOptions> = {}): Promise<Studio> {
  return await Studio.open({
    ...extra,
    switches: { ...QUIET_SWITCHES, ...extra.switches },
    projectDir: PROJECT,
    root: join(fixture.root, name),
    python: PYTHON,
    profile: PROFILE,
    credentials: join(fixture.root, "credentials.json"),
    model: { provider: "faux", modelId: "faux-1", thinking: "off" },
    models,
    engine: fixture.engine.client,
  });
}

/** Wait until the asynchronous turn-end guard inspection for `key` finishes so `curator.checkOnce()` never races `goingOn()`. */
export async function waitForTurnEnd(studio: Studio, key: string, timeoutMs = 10_000): Promise<void> {
  const id = (await studio.conversations.conversation(key)).id;
  const deadline = Date.now() + timeoutMs;
  while (studio.extensions.turnEnd.reading(id)) {
    if (Date.now() > deadline) throw new Error(`turnEnd.reading(${key}) did not settle`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** A compact transcript for assertion messages: one line per message. */
export function transcript(messages: readonly Message[]): string {
  return messages
    .map((message) => {
      const sections = message.role === "system" ? Object.keys(message.sections ?? {}).join(",") : "";
      const content =
        (sections ? `[sections ${sections}] ` : "") +
        (typeof message.content === "string"
          ? message.content
          : message.content
              .map((part) =>
                part.type === "text" ? part.text : part.type === "toolCall" ? `call ${part.name}(${JSON.stringify(part.arguments)})` : part.type,
              )
              .join(" "));
      return `${message.role}: ${content.replace(/\s+/g, " ").slice(0, 300)}`;
    })
    .join("\n");
}

/** Propose a build the way Agent Builder does: an agent definition's instructions travel as its Playbook and its role
 * as its node's. Fixtures write a definition whole, as the agent plane reads it. */
export function proposeBuild(engine: EngineClient, body: Parameters<EngineClient["proposeBuild"]>[0]) {
  const asset = body.asset as { kind?: string; content?: { instructions?: string; role?: { owns: string[]; notOwns: string[] } } & JsonObject };
  if (asset.kind !== "agent" || (asset.content?.instructions === undefined && asset.content?.role === undefined)) return engine.proposeBuild(body);
  const { instructions, role, ...content } = asset.content;
  return engine.proposeBuild({ ...body, asset: { ...body.asset, content } as JsonObject, ...(instructions !== undefined ? { playbook: instructions } : {}), ...(role ? { role } : {}) });
}


// Scripted inspectors follow the same original-reading protocol as native inspectors.
/** What a scripted turn-end reading reads: its one input, in which the host shows the outcomes, delivered results and
 * tool purposes (platform design §138.1). `contract`: a tool whose registered purpose the reading must be shown. */
export function inspectionEvidence(messages: readonly Message[], contract?: string) {
  const first = messages.find(message => message.role === "user");
  const original = typeof first?.content === "string" ? first.content : "";
  if (contract) assert.ok(original.includes(`- ${contract}:`), "the registered contract is shown to the reading");
  return { original, observed: original, pending: undefined as ReturnType<typeof calls> | undefined };
}
