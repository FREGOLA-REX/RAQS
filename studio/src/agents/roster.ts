// Agents the user built are assets on the engine's one asset plane: drafted in a Forge build, adopted by the user after
// an independent smoke review, rolled back or retired like any other asset. Each agent is two assets (platform design
// §39.1): its definition (kind "agent": who it is and what it may do) and its Playbook (kind "playbook": its working
// instructions, which member learning improves); its role is its node's in the organization (§40.7). The agent plane
// reads the three together as one definition. A conversation or a work unit runs one exact pair of versions under the
// organization version it was held to; adopting a new version never changes work already running.

import { createHash } from "node:crypto";
import type { AssetBody, AssetItem, EngineClient, JsonObject } from "../engine/client.ts";
import { dispatchableTargets, type Role } from "./organization.ts";
import type { ModelChoice } from "../models/index.ts";
import { RequestError } from "../shared/errors.ts";
import type { TrialCapabilitySummary } from "../connectors/grants.ts";

/** What an agent may do beyond reasoning and planning, each a whole capability of the platform. */
export const CAPABILITIES = ["read_research", "research", "web", "read_files", "files", "delegate", "pages"] as const;
export type Capability = (typeof CAPABILITIES)[number];

export const CAPABILITY_TEXT: Record<Capability, string> = {
  // Its limits are the engine's work, not the agent's reasoning: arithmetic on recorded figures is part of reading them
  // (D209 native01: "no computation" was read as no arithmetic, and a cost review left its gap unquantified).
  read_research: "read research, sources, metadata and existing results, and work with their recorded figures; no market-data downloads, new runs or evaluations, or asset changes",
  research: "fetch and read data, read research resources and results, draft studies and run sealed evaluation (the engine's workspace tools), and read the web",
  // Reading public sources is not research mutation: a read-only reviewer may still cite the rules in force (Q-01).
  web: "search the web and read public pages and online PDFs, each kept in the Library as a snapshot to cite",
  files: "read, write and edit the user's workspace files",
  read_files: "read the user's workspace files without writing or editing them",
  delegate: "start work units, studies among them, and coordinate their reports",
  pages: "open the platform's own pages in the app for the user (not web pages)",
};

/** A capability another includes: with both granted only the wider one is said, so the narrower one's limits ("no
 * fetching…") never contradict it (candidate finding 91). */
const INCLUDED_IN: Partial<Record<Capability, Capability>> = { read_research: "research", web: "research", read_files: "files" };

/** What `declared` comes to under a caller that may do no more than `limits` (all when unset), by capability, not by
 * name: one the caller holds, or holds through a wider one that includes it, stands; a wider one the caller lacks comes
 * down to the narrower ones it includes that the caller holds (files to read_files, research to read_research and web). */
export function capped(declared: readonly Capability[], limits: readonly string[] | undefined): Capability[] {
  if (!limits) return [...declared];
  const holds = (item: Capability) => limits.includes(item) || (INCLUDED_IN[item] !== undefined && limits.includes(INCLUDED_IN[item]!));
  const granted = new Set<Capability>();
  for (const item of declared) {
    if (holds(item)) granted.add(item);
    else for (const narrower of CAPABILITIES.filter((other) => INCLUDED_IN[other] === item)) if (holds(narrower)) granted.add(narrower);
  }
  return CAPABILITIES.filter((item) => granted.has(item));
}

/** What an agent can do, in one line of its instructions. */
export function capabilityLine(capabilities: readonly Capability[]): string {
  const said = capabilities.filter((item) => !(INCLUDED_IN[item] && capabilities.includes(INCLUDED_IN[item]!)));
  return said.length ? said.map((item) => CAPABILITY_TEXT[item]).join("; ") : "reason, plan and answer; no platform tools beyond planning";
}

export type AgentDefinition = {
  name: string;
  role: { owns: string[]; notOwns: string[] };
  /** The agent's own working instructions, in the second person. */
  instructions: string;
  capabilities: Capability[];
  model?: ModelChoice;
  /** What discovery shows: one or two sentences and a few tags. */
  card: { summary: string; tags: string[] };
  /** Typical tasks; the sandbox smoke test runs each before a version can be adopted. */
  samples: string[];
  /** Provenance when installed by a plugin package. */
  package?: string;
  path?: string;
  qualified?: string;
  tools?: string[];
  not_run_tools?: string[];
};

/** A trial's verdicts; `subject` names the component a plugin build's trial tried (§210.6). */
export type SmokeReceipt = { at: number; results: { task: string; subject?: string; passed: boolean; reasons: string; answer_metrics?: { whitespace_words: number; unicode_code_points: number }; trialCapabilities?: TrialCapabilitySummary }[] };

/** One adopted agent: its asset identity, exact version and definition, and the exact Playbook its instructions are. */
export type AgentEntry = { id: string; version: string; definition: AgentDefinition; playbook: PlaybookRef | null };
/** An agent's Playbook at one exact version. */
export type PlaybookRef = { id: string; version: string };

export const playbookId = (node: string): string => `playbook-${node}`;

export const agentId = (name: string): string => `agent-${createHash("sha256").update(name.trim().toLowerCase()).digest("hex").slice(0, 10)}`;

/** What the engine stores for a definition: the agent asset, its instructions as its Playbook, and its role for its
 * node. */
export function toAsset(definition: AgentDefinition): { asset: AssetBody; playbook: string; role: Role } {
  const { name, card, instructions, role, ...content } = definition;
  return { asset: { kind: "agent", name, scope: card.summary, content: { ...content, card } as JsonObject }, playbook: instructions, role };
}

/** How an agent reads its Playbook: marked as learned guidance where it stands, beside the platform's rule on it
 * (prompts.ts GUIDANCE, §215). Unmarked, a member read its Playbook as its own identity and kept it over the user's
 * request (case guidance01). */
export const playbookText = (text: string): string =>
  `[Your Playbook: standing instructions for how you work, adopted from what earlier work taught or set by the user. They give way to what the user asks now, as the platform's rule on learned guidance says.]\n${text}`;

/** The Playbook asset of an agent's instructions. */
export const playbookAsset = (name: string, instructions: string): JsonObject => ({ kind: "playbook", name, scope: `Working instructions of ${name}`, content: { instructions } }) as unknown as JsonObject;

const fromAssets = (item: AssetItem, playbooks: ReadonlyMap<string, AssetItem>, roles: ReadonlyMap<string, Role>): AgentEntry => {
  const playbook = playbooks.get(playbookId(item.id));
  return {
    id: item.id,
    version: item.version,
    definition: {
      name: item.asset.name,
      ...(item.asset.content as unknown as Omit<AgentDefinition, "name" | "instructions" | "role">),
      role: roles.get(item.id) ?? { owns: [], notOwns: [] },
      instructions: String((playbook?.asset.content as { instructions?: string } | undefined)?.instructions ?? ""),
    },
    playbook: playbook ? { id: playbook.id, version: playbook.version } : null,
  };
};

/** The roster read from the asset plane. */
export class Roster {
  private readonly engine: EngineClient;

  constructor(engine: EngineClient) {
    this.engine = engine;
  }

  async list(preview?: string): Promise<AgentEntry[]> {
    const [agents, playbooks, organization] = await Promise.all([this.engine.assets("agent", preview), this.engine.assets("playbook", preview), this.engine.organization(preview)]);
    const byId = new Map(playbooks.map((item) => [item.id, item]));
    const roles = new Map(organization.nodes.flatMap((node) => (node.role ? [[node.id, node.role] as const] : [])));
    return agents.map((item) => fromAssets(item, byId, roles));
  }

  /** The Research Assistant's Playbook in force, when learning or the user has given it one. */
  async assistant(): Promise<{ ref: PlaybookRef; instructions: string } | undefined> {
    const found = (await this.engine.assets("playbook")).find((item) => item.id === playbookId("research-assistant"));
    return found ? { ref: { id: found.id, version: found.version }, instructions: String((found.asset.content as { instructions?: string }).instructions ?? "") } : undefined;
  }

  /** Adopted agents a need is about, best first: the asset plane's recall, the same one skills and memory use.
   * `within` limits it to the agents a node may hand work to. */
  async search(query: string, limit: number, within?: readonly string[]): Promise<AgentEntry[]> {
    return (await this.searchResult(query, limit, within)).matches;
  }

  async searchResult(query: string, limit: number, within?: readonly string[]): Promise<{ matches: AgentEntry[]; degraded: boolean }> {
    return this.searchOffered(query, limit, within);
  }

  /** Adopted agents a need is about, best first, among `within` when given. Sends `within` via `ids` (never `node`,
   * which scopes skill mounts) so the engine filters authorized candidates before ranking and truncation. */
  async searchOffered(query: string, limit: number, within?: readonly string[], preview?: string): Promise<{ matches: AgentEntry[]; degraded: boolean }> {
    if (within && within.length === 0) return { matches: [], degraded: false };
    const allowed = within ? [...new Set(within)] : undefined;
    const roster = await this.list(preview);
    const allowedSet = allowed ? new Set(allowed) : undefined;
    const byId = new Map(roster.map((entry) => [entry.id, entry] as const));
    const ids = allowed?.map((id) => {
      const entry = byId.get(id);
      return preview && entry ? `${entry.id}@${entry.version}` : id;
    });
    const recallWithin = ids || preview ? { ...(ids ? { ids } : {}), ...(preview ? { preview } : {}) } : undefined;
    const result = await this.engine.recallAssetResult(query.slice(0, 2000), ["agent"], limit, undefined, recallWithin);
    const matches = result.items
      .map((item) => roster.find((entry) => `${entry.id}@${entry.version}` === item.ref && (!allowedSet || allowedSet.has(entry.id))))
      .filter((match): match is AgentEntry => match !== undefined)
      .slice(0, limit);
    return { matches, degraded: result.retrieval.degraded };
  }

  /** Whom a node may hand work to: authorized dispatch targets from the organization's authoritative projection
   * (ROOT includes ungated descendants; non-ROOT is limited to direct reports; Agent Builder is excluded). */
  async offered(node: string, preview?: string): Promise<{ dispatchable: string[] }> {
    const view = await this.engine.organizationNode(node, preview);
    return { dispatchable: dispatchableTargets(view).map((target) => target.id) };
  }

  /** The adopted version an id, display name, or plugin-qualified name refers to; undefined when there is none. */
  async resolve(ref: string, preview?: string): Promise<AgentEntry | undefined> {
    const roster = await this.list(preview);
    const trimmed = ref.trim();
    const lower = trimmed.toLowerCase();
    return (
      roster.find((entry) => entry.id === ref) ??
      roster.find((entry) => entry.definition.name === trimmed || entry.definition.qualified === trimmed) ??
      roster.find((entry) => entry.definition.name.toLowerCase() === lower || entry.definition.qualified?.toLowerCase() === lower)
    );
  }

  /** Apply a built definition over the exact source, retaining package provenance and unchanged discovery scope. */
  async buildPayload(definition: AgentDefinition, id: string, version: string | null, options?: { inheritModel: boolean }) {
    const built = toAsset(definition);
    if (!version) return built;
    const original = (await this.engine.assetHistory(id)).versions.find(item => item.version === version)?.asset;
    if (!original) throw new RequestError("The build's original Agent version is unavailable");
    const card = original.content.card as AgentDefinition["card"] | undefined;
    const content: JsonObject = { ...original.content, ...built.asset.content };
    if (!definition.model && !options?.inheritModel) delete content.model;
    return { ...built, asset: { ...original, name: definition.name, scope: card?.summary === definition.card.summary ? original.scope : built.asset.scope, content } };
  }

  /** Pin adopted assets selected for a draft. Publication applies the identities in the organization. */
  async mounts(refs: readonly string[]): Promise<{ id: string; name: string; ref: string; kind: "skill" | "plugin" }[]> {
    const found = new Map<string, { id: string; name: string; ref: string; kind: "skill" | "plugin" }>();
    for (const ref of refs) {
      const id = ref.split("@")[0] ?? "";
      const history = await this.engine.assetHistory(id).catch(() => undefined);
      const active = history?.versions.find((item) => item.active);
      if (!active) throw new RequestError(`No adopted asset ${ref} is available to mount`);
      const plugin = active.asset.kind === "plugin";
      if (!plugin && active.asset.kind !== "skill") {
        throw new RequestError(`${ref} is a ${active.asset.kind} asset. Select an adopted Skill or installed Plugin.`);
      }
      const exact = `${id}@${active.version}`;
      if ((plugin || ref !== id) && ref !== exact) throw new RequestError(`Inspect and select the currently adopted version ${exact} for ${ref}.`);
      found.set(id, { id, name: active.asset.name, ref: exact, kind: plugin ? "plugin" : "skill" });
    }
    return [...found.values()];
  }

  /** The instructions of one exact agent version: who it is, what it owns and does not, and its Playbook. The skills
   * mounted on it arrive each turn as a catalog and are read when needed, not carried here. */
  async instructions(entry: { version: string; definition: AgentDefinition }): Promise<string> {
    const { definition } = entry;
    return [
      `You are ${definition.name}, an agent in the user's organization on this quantitative research platform (version ${entry.version.slice(0, 16)}).`,
      ...(definition.role.owns.length ? [`You own: ${definition.role.owns.join("; ")}.`] : []),
      ...(definition.role.notOwns.length ? [`You do not do: ${definition.role.notOwns.join("; ")}. When asked for those, say so and suggest who or what can.`] : []),
      `You can: ${capabilityLine(definition.capabilities)}.`,
      "",
      playbookText(definition.instructions),
    ].join("\n");
  }
}

/** The checks a definition must pass to be drafted; returns the definition normalized. */
/** The working instructions' length limit; a refusal states the length and how much to cut. */
export const INSTRUCTIONS_LIMIT = 12000;

export function checkDefinition(input: AgentDefinition, roster: readonly AgentEntry[], self?: string, limit = INSTRUCTIONS_LIMIT): AgentDefinition {
  const problems: string[] = [];
  const name = input.name?.trim() ?? "";
  if (name.length < 2 || name.length > 40) problems.push("name has 2 to 40 characters");
  if (roster.some((entry) => entry.id !== self && entry.definition.name.trim().toLowerCase() === name.toLowerCase())) problems.push(`the name ${name} is taken on the roster`);
  const owns = (input.role?.owns ?? []).map(item => item.trim()).filter(Boolean);
  const notOwns = (input.role?.notOwns ?? []).map(item => item.trim()).filter(Boolean);
  if (!owns.length) problems.push("role.owns lists what the agent is responsible for");
  if (!notOwns.length) problems.push("role.notOwns lists what it does not do");
  const instructions = input.instructions?.trim() ?? "";
  if (instructions.length < 80 || instructions.length > limit) problems.push(`instructions have 80 to ${INSTRUCTIONS_LIMIT} characters; these have ${instructions.length}${instructions.length > INSTRUCTIONS_LIMIT ? `, so cut at least ${instructions.length - INSTRUCTIONS_LIMIT}` : ""}`);
  const unknown = (input.capabilities ?? []).filter((item) => !(CAPABILITIES as readonly string[]).includes(item));
  if (unknown.length) problems.push(`unknown capabilities ${unknown.join(", ")}; choose from ${CAPABILITIES.join(", ")}`);
  if (!input.card?.summary?.trim()) problems.push("card.summary says in a sentence what the agent is for");
  const samples = (input.samples ?? []).map((task) => task.trim()).filter(Boolean);
  if (samples.length < 2 || samples.length > 5) problems.push("samples hold 2 to 5 typical tasks for the smoke test");
  if (problems.length) throw new RequestError(`The definition is not ready: ${problems.join("; ")}`);
  return {
    name,
    role: { owns, notOwns },
    instructions,
    capabilities: [...new Set(input.capabilities)].sort() as Capability[],
    ...(input.model ? { model: input.model } : {}),
    card: { summary: input.card.summary.trim(), tags: (input.card.tags ?? []).map((tag) => tag.trim()).filter(Boolean).slice(0, 8) },
    samples,
  };
}

/** What discovery shows of an agent. */
export const card = ({ id, version, definition }: AgentEntry) => ({
  id,
  name: definition.name,
  summary: definition.card.summary,
  owns: definition.role.owns,
  leavesToOthers: definition.role.notOwns,
  capabilities: definition.capabilities,
  ...(definition.model ? { model: definition.model } : {}),
  ...(definition.package ? { package: definition.package } : {}),
  ...(definition.qualified ? { qualified: definition.qualified } : {}),
  version,
});
