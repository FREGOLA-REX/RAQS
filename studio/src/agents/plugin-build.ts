// A plugin build (platform design §210.4, §210.6): the Builder's second kind. Its draft is the package's authored
// components, skills and plugin agents, assembled into the standard plugin layout; the engine's importer checks and
// stages it as the build's one candidate, which the trials read and publication installs exactly.

import { Type } from "@earendil-works/pi-ai";
import type { JsonObject } from "../engine/client.ts";
import { RequestError } from "../shared/errors.ts";
import { INSTRUCTIONS_LIMIT } from "./roster.ts";

/** A skill's reference file (§197.5, §210.4): text the build wrote, or a text file of the user's workspace taken at its
 * version when the draft was saved (`source`); its description says what the skill uses it for. */
export type PluginReference = { name: string; description: string; text?: string; file?: string; source?: { path: string; sha: string } };
export type PluginSkillDraft = { name: string; description: string; instructions: string; samples: string[]; references?: PluginReference[] };
export type PluginAgentDraft = { name: string; description: string; tools: string[]; instructions: string; samples: string[] };
export type PluginAssetReference = { ref: string; samples: string[] };
export type PluginDraft = { name: string; description: string; version?: string; skills: PluginSkillDraft[]; agents: PluginAgentDraft[]; references?: PluginAssetReference[] };

/** The tools a plugin agent may name: each maps to a capability of the platform (§209); others are not run here. */
export const PLUGIN_AGENT_TOOLS = ["Read", "Grep", "Glob", "Write", "Edit", "WebFetch", "WebSearch", "Task", "Research"] as const;
/** A reference file's size bound, in characters. */
export const REFERENCE_CHARS = 200_000;
/** Trial runs a plugin build pays for: each sample is one sandbox run and one judging. */
export const PLUGIN_SAMPLES = 6;

// A new component is named in kebab-case; a changed one keeps the name it was installed with (§210.4), so names follow
// the importer's rules rather than one style.
const NAME = { pattern: "^[A-Za-z0-9][A-Za-z0-9 ._-]{1,59}$", description: "kebab-case for a new one (2 to 60 characters); an existing one keeps its name" };
const PLUGIN_NAME = { pattern: "^[A-Za-z0-9][A-Za-z0-9 ._-]{1,59}$", description: "kebab-case, 2 to 60 characters; spaces are normalized to hyphens for new plugins; a change keeps the plugin's name" };
const DESCRIPTION = Type.String({ minLength: 10, maxLength: 300, description: "One line: what it is for and when to use it" });
const INSTRUCTIONS = Type.String({ minLength: 80, description: `At most ${INSTRUCTIONS_LIMIT} characters` });
const SAMPLES = Type.Array(Type.String({ minLength: 20, maxLength: 2000 }), { minItems: 1, maxItems: 2, description: "Unsolved requests its trial runs, with accessible inputs" });

export const PLUGIN_DRAFT_PARAMETERS = Type.Object({
  name: Type.String(PLUGIN_NAME),
  description: DESCRIPTION,
  version: Type.Optional(Type.String({ pattern: "^[0-9]+(\\.[0-9]+){0,2}$" })),
  references: Type.Optional(Type.Array(Type.Object({
    ref: Type.String({ pattern: "^[^@]+@[a-f0-9]{64}$", description: "Exact adopted Skill or placed Agent ref from forge_catalog_search" }),
    samples: SAMPLES,
  }, { additionalProperties: false }), { maxItems: PLUGIN_SAMPLES })),
  skills: Type.Array(Type.Object({
    name: Type.String(NAME), description: DESCRIPTION, instructions: INSTRUCTIONS, samples: SAMPLES,
    references: Type.Optional(Type.Array(Type.Object({
      name: Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,80}\\.(md|txt|csv|json|yaml|yml)$", description: "A text file name: .md, .txt, .csv, .json or .yaml" }),
      description: Type.String({ minLength: 10, maxLength: 300, description: "One line: what the skill uses it for" }),
      text: Type.Optional(Type.String({ minLength: 1, maxLength: REFERENCE_CHARS, description: "Its content, when you write it" })),
      file: Type.Optional(Type.String({ minLength: 1, maxLength: 500, description: "A text file of the user's workspace to take as it is now: the path you read it by, or its workspace path as files_find or a read receipt gives it" })),
    }, { additionalProperties: false }), { maxItems: 6 })),
  }, { additionalProperties: false }), { maxItems: 6 }),
  agents: Type.Array(Type.Object({
    name: Type.String(NAME),
    description: DESCRIPTION,
    tools: Type.Array(Type.String(), { maxItems: 24, description: "Choose a new agent's tools from Read, Grep, Glob, Write, Edit, WebFetch, WebSearch, Task, Research. Retain an imported agent's existing tool declarations when leaving it unchanged." }),
    instructions: INSTRUCTIONS,
    samples: SAMPLES,
  }, { additionalProperties: false }), { maxItems: 4 }),
}, { additionalProperties: false });

/** The installed plugin a change starts from (§210.4): its version, its own manifest, where each editable component
 * lives, the files the change keeps byte for byte, and its components as the starting draft (without samples, which a
 * package does not carry). */
export type PluginBase = { id: string; version: string; componentBasis?: string; manifest: JsonObject; paths: Record<string, string>; kept: string[]; original: PluginDraft };

const toKebabSlug = (raw: string): string =>
  raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);

/** The checks a plugin draft must pass before the engine reads it; returns it normalized. */
export function checkPluginDraft(draft: PluginDraft, base?: PluginBase): PluginDraft {
  // CODEX-UX-W3-V6-FORGE-P1: Normalize display-style names with spaces on NEW plugins/components to valid kebab-case
  // instead of rejecting before execution when the user provides a human title (e.g. "Dividend Yield Sanity Checker").
  const normalizedName = base
    ? draft.name.trim()
    : /\s/.test(draft.name)
      ? toKebabSlug(draft.name)
      : draft.name.trim();
  const normalizedSkills = draft.skills.map((item) => {
    const isExisting = Boolean(base?.original.skills.some((s) => s.name === item.name));
    const name = !isExisting && /\s/.test(item.name) ? toKebabSlug(item.name) : item.name.trim();
    return { ...item, name };
  });
  const normalizedAgents = draft.agents.map((item) => {
    const isExisting = Boolean(base?.original.agents.some((a) => a.name === item.name));
    const name = !isExisting && /\s/.test(item.name) ? toKebabSlug(item.name) : item.name.trim();
    return { ...item, name };
  });
  const problems: string[] = [];
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{1,59}$/.test(normalizedName)) {
    problems.push("plugin name must be 2 to 60 ASCII letters, digits, dots, underscores, or hyphens");
  }
  if (base && normalizedName !== base.original.name) problems.push(`a change of the plugin ${base.original.name} keeps its name`);
  const components = [...normalizedSkills, ...normalizedAgents];
  const references = draft.references ?? [];
  if (!components.length && !references.length) problems.push("a plugin needs at least one authored or existing component");
  const identities = references.map(({ ref }) => ref.split("@", 1)[0]);
  if (new Set(identities).size !== identities.length) problems.push("select each existing component only once");
  const names = components.map((item) => item.name);
  const repeated = names.filter((name, index) => names.indexOf(name) !== index);
  if (repeated.length) problems.push(`each skill and plugin agent has its own name; ${[...new Set(repeated)].join(", ")} repeats`);
  const long = components.filter((item) => item.instructions.length > INSTRUCTIONS_LIMIT);
  if (long.length) problems.push(long.map((item) => `${item.name}'s instructions have ${item.instructions.length} of ${INSTRUCTIONS_LIMIT} characters; cut ${item.instructions.length - INSTRUCTIONS_LIMIT}`).join("; "));
  for (const agent of normalizedAgents) {
    const original = base?.original.agents.find((item) => item.name === agent.name);
    const supported = new Set<string>([...PLUGIN_AGENT_TOOLS, ...(original?.tools ?? [])]);
    if (!original && !agent.tools.length) problems.push(`${agent.name} needs an explicit tool list`);
    if (agent.tools.some(tool => !supported.has(tool))) problems.push(`${agent.name} may only add tools from ${PLUGIN_AGENT_TOOLS.join(", ")}`);
    if (!agent.tools.length && original?.tools.length) problems.push(`${agent.name} must retain an explicit tool list when it has one`);
  }
  for (const skill of normalizedSkills) {
    const references = skill.references ?? [];
    const names = references.map((item) => item.name);
    if (names.some((name, index) => names.indexOf(name) !== index)) problems.push(`${skill.name}'s reference files each have their own name`);
    for (const reference of references) if (Boolean(reference.text) === Boolean(reference.file)) problems.push(`${skill.name}'s reference ${reference.name} is either text you write or a workspace file, not both or neither`);
  }
  const samples = [...components, ...references].reduce((total, item) => total + item.samples.length, 0);
  if (samples > PLUGIN_SAMPLES) problems.push(`its components have ${samples} samples in all; the trials run at most ${PLUGIN_SAMPLES}`);
  if (problems.length) throw new RequestError(`The plugin draft was not saved: ${problems.join("; ")}`);
  const line = (text: string) => text.replace(/\s+/g, " ").trim();
  return {
    name: normalizedName,
    description: line(draft.description),
    ...(draft.version ? { version: draft.version } : {}),
    ...(draft.references ? { references } : {}),
    skills: normalizedSkills.map((item) => ({ ...item, description: line(item.description), instructions: item.instructions.trim() })),
    agents: normalizedAgents.map((item) => ({ ...item, description: line(item.description), tools: [...new Set(item.tools)], instructions: item.instructions.trim() })),
  };
}

/** The next version a change is given when its draft names none: the base's, one minor step on. */
function nextVersion(version: unknown): string {
  const parts = String(version ?? "1.0.0").split(".").map((part) => Number.parseInt(part, 10));
  return Number.isFinite(parts[0]) ? `${parts[0]}.${(Number.isFinite(parts[1]) ? parts[1]! : 0) + 1}.0` : "1.1.0";
}

/** The draft in the standard plugin layout, as the engine's importer reads it (§209). A change writes each component
 * that keeps its name at the path it was installed at, so its identity stays, and keeps the base manifest's fields. */
export function pluginFiles(draft: PluginDraft, base?: PluginBase): Record<string, string> {
  const manifest = { ...(base?.manifest ?? {}), name: draft.name, version: draft.version ?? (base ? nextVersion(base.manifest.version) : "1.0.0"), description: draft.description };
  const files: Record<string, string> = { ".claude-plugin/plugin.json": `${JSON.stringify(manifest, null, 2)}\n` };
  for (const skill of draft.skills) {
    const entry = base?.paths[`skill:${skill.name}`] ?? `skills/${skill.name}/SKILL.md`;
    const original = base?.original.skills.find((item) => item.name === skill.name);
    // A skill's references sit in its folder, and its text says what each is for, so an agent reads the one it needs.
    const references = skill.references ?? [];
    if (original?.description === skill.description && original.instructions === skill.instructions && references.length === 0 && base?.kept.includes(entry)) continue;
    const listed = references.length ? `\n\n## Reference files\n\nRead one with skill_read (part references/<name>) when the work needs it.\n\n${references.map((item) => `- references/${item.name}: ${item.description}`).join("\n")}` : "";
    files[entry] = `---\nname: ${skill.name}\ndescription: ${skill.description}\n---\n\n${skill.instructions}${listed}\n`;
    for (const reference of references) files[`${entry.replace(/SKILL\.md$/, "")}references/${reference.name}`] = reference.text!;
  }
  for (const agent of draft.agents) {
    const entry = base?.paths[`agent:${agent.name}`] ?? `agents/${agent.name}.md`;
    const original = base?.original.agents.find((item) => item.name === agent.name);
    if (original?.description === agent.description && original.instructions === agent.instructions && original.tools.join(",") === agent.tools.join(",") && base?.kept.includes(entry)) continue;
    files[entry] = `---\nname: ${agent.name}\ndescription: ${agent.description}\ntools: ${agent.tools.join(", ")}\n---\n\n${agent.instructions}\n`;
  }
  return files;
}

/** The base files a change keeps: all but the folders of skills the draft no longer has, whose references go with them,
 * and the files the draft writes anew. */
export function keptFiles(draft: PluginDraft, base: PluginBase, written: Record<string, string>): string[] {
  const dropped = base.original.skills.filter((skill) => !draft.skills.some((item) => item.name === skill.name)).map((skill) => base.paths[`skill:${skill.name}`]!.replace(/SKILL\.md$/, ""));
  const removedAgents = new Set(base.original.agents.filter((agent) => !draft.agents.some((item) => item.name === agent.name)).map((agent) => base.paths[`agent:${agent.name}`]));
  return base.kept.filter((path) => !removedAgents.has(path) && !dropped.some((folder) => path.startsWith(folder)) && !(path in written));
}

/** Every sample of the draft with the component it tries, in the draft's order: plugin agents, then skills. */
export function pluginSamples(draft: PluginDraft): ({ kind: "agent" | "skill"; name: string; task: string } | { kind: "reference"; ref: string; task: string })[] {
  return [
    ...draft.agents.flatMap((agent) => agent.samples.map((task) => ({ kind: "agent" as const, name: agent.name, task }))),
    ...draft.skills.flatMap((skill) => skill.samples.map((task) => ({ kind: "skill" as const, name: skill.name, task }))),
    ...(draft.references ?? []).flatMap(({ ref, samples }) => samples.map((task) => ({ kind: "reference" as const, ref, task }))),
  ];
}

/** What a sandbox agent trying one draft skill is told: it is the platform's general agent with that skill mounted. */
export const SKILL_TRIAL =
  "You are a general agent of the user's quantitative research platform, answering one request. A skill is mounted on you; its catalog says when to use it. Your VERY FIRST tool call MUST be skill_read on the mounted skill (using its id or name from [Skills mounted on you]) so you read its full SKILL.md before writing any answer — never ask the user to read the skill and never answer from memory before calling skill_read. After skill_read returns, follow its checklist directly to complete the work from what you can read, and say plainly what you could not check.";
