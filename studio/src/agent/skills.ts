// Skills reach an agent as they are needed. Mounting decides what an agent may use; each turn it sees only the
// catalog of what is mounted on it (a name and when to use each, the ones this turn is about first), and it reads a
// skill's SKILL.md when it decides to use it, a reference file or a script only when the SKILL.md calls for them.
// A conversation follows its node's mounts now; a unit keeps the ones its node had when it started. The node's rules
// for handing work and its reports' handoffs (platform design §30.2) come with the catalog, kept the same way.

import type { Context } from "@earendil-works/chord/context";
import { createHash } from "node:crypto";
import { Type } from "@earendil-works/pi-ai";
import { defineExtension, defineTool, GenerationTask, ToolTask, hook, section, type ConversationId, type DocumentReader, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { BUILDER, type DispatchTarget, FULL_REPORTS_THRESHOLD, type GatedTarget, type MountCard, organizationRelevantNote, organizationSection, type Report, ROOT } from "../agents/organization.ts";
import { EngineError, type EngineClient, type JsonObject } from "../engine/client.ts";
import { errorFields, logger } from "../log.ts";
import { SKILL_KINDS } from "../shared/asset-kinds.ts";
import { type Binding, BindingDoc } from "./documents.ts";
import type { WorkFactsWriter } from "./facts.ts";
import { latestUserText, OWN_WORDS, type RecallText } from "./recall.ts";
import { factSite, UnitInfoDoc } from "./work.ts";

const log = logger("skills");

/** Characters of catalog per request; beyond it the agent finds the rest with skill_search. */
const CATALOG_BUDGET = 2000;
const RELEVANT = 4;
/** Maximum non-handed skills shown on a general work unit's first-screen catalog (full mounts remain searchable). */
const GENERAL_FIRST_SCREEN = 4;
/** Hard render cap on a skill line's `Not for:` boundary summary so catalog budget retains headroom for 5+ mounts. */
const MAX_BOUNDARY_DISPLAY_CHARS = 80;
const TIMEOUT_MS = 1500;

export function compactBoundaries(boundaries: readonly string[] | undefined): string {
  if (!boundaries?.length) return "";
  const cleaned = boundaries.map((item) => item.replace(/\s+/g, " ").trim()).filter(Boolean);
  if (!cleaned.length) return "";
  const joined = cleaned.join("; ");
  if (joined.length <= MAX_BOUNDARY_DISPLAY_CHARS) return joined;
  const first = cleaned[0]!;
  return first.length <= MAX_BOUNDARY_DISPLAY_CHARS ? first : `${first.slice(0, MAX_BOUNDARY_DISPLAY_CHARS - 1).trimEnd()}…`;
}

export const skillIdOf = (ref: string): string => ref.split("@")[0]!;

/** Resolve a work unit's effective mounts into one exact version per asset ID:
 * explicitly handed exact versions take precedence over organization mounts of the same skill ID while preserving
 * exact provenance (`mount_sources`). */
export function resolveWorkMounts(
  orgMounts: readonly Pick<MountCard, "id" | "ref" | "sources">[],
  handed: readonly Pick<MountCard, "id" | "ref">[],
): { mounts: string[]; handedRefs: string[]; sources: Record<string, string[]> } {
  const handedById = new Map<string, string>();
  const handedRefs: string[] = [];
  for (const card of handed) {
    if (handedById.has(card.id)) continue;
    handedById.set(card.id, card.ref);
    handedRefs.push(card.ref);
  }
  const mounts: string[] = [];
  const sources: Record<string, string[]> = {};
  const seen = new Set<string>();
  for (const card of orgMounts) {
    if (seen.has(card.id)) continue;
    seen.add(card.id);
    const handedRef = handedById.get(card.id);
    if (handedRef) {
      mounts.push(handedRef);
      const sameVersionSources = handedRef === card.ref ? (card.sources ?? []) : [];
      sources[handedRef] = [...new Set(["handed", ...sameVersionSources])];
    } else {
      mounts.push(card.ref);
      if (card.sources?.length) sources[card.ref] = [...new Set(card.sources)];
    }
  }
  for (const card of handed) {
    if (seen.has(card.id)) continue;
    seen.add(card.id);
    mounts.push(card.ref);
    sources[card.ref] = ["handed"];
  }
  return { mounts, handedRefs, sources };
}

/** Normalize a mount ref list to at most one exact version per asset ID. When duplicate versions of an asset ID appear
 * in `refs` (e.g. a legacy persisted binding), an explicitly handed ref present in `refs` wins. */
export function dedupeMountRefs(refs: readonly string[], handedRefs?: readonly string[]): string[] {
  const present = new Set(refs);
  const handedById = new Map<string, string>();
  for (const ref of handedRefs ?? []) {
    if (!present.has(ref)) continue;
    const id = skillIdOf(ref);
    if (!handedById.has(id)) handedById.set(id, ref);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const ref of refs) {
    const id = skillIdOf(ref);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(handedById.get(id) ?? ref);
  }
  return out;
}

type Given = {
  skills: MountCard[];
  refused: string[];
  connectors: string[] | undefined;
  routing: string;
  reports: Report[];
  dispatchable?: DispatchTarget[];
  gated?: GatedTarget[];
  version: string | null | undefined;
};

/** What the organization gives this conversation: its node's mounts, rules and reports' handoffs now, or what a unit's
 * node had when it started (`version` undefined: the unit's own record says); and the data tools refused to it. */
export async function mounted(engine: EngineClient, binding: Binding | undefined, signal?: AbortSignal, hints = false): Promise<Given> {
  if (binding?.mounts) {
    const effective = dedupeMountRefs(binding.mounts, binding.handed?.refs);
    return {
      skills: await engine.skillCards(effective, signal, binding.preview, hints),
      refused: binding.toolsOff ?? [],
      connectors: undefined,
      routing: binding.routing ?? "",
      reports: binding.reports ?? [],
      ...(binding.dispatchable ? { dispatchable: binding.dispatchable } : {}),
      ...(binding.gated ? { gated: binding.gated } : {}),
      version: undefined,
    };
  }
  const view = await engine.organizationNode(binding?.node ?? ROOT, binding?.preview, hints);
  return {
    skills: view.mounts,
    refused: view.tools_off,
    connectors: view.connectors.map((item) => item.name),
    routing: view.routing,
    reports: view.reports,
    ...(view.dispatchable ? { dispatchable: view.dispatchable } : {}),
    ...(view.gated ? { gated: view.gated } : {}),
    version: view.version,
  };
}

/** The catalog: handed skills first (never truncated, deduplicated by exact ref), then relevant skills aligned by
 * exact `id@version` ref in retrieval rank order, followed by other mounted skills within budget (and capped to
 * `GENERAL_FIRST_SCREEN` extras for general work units so first-screen prompt stays focused). */
export function skillCatalog(
  skills: readonly MountCard[],
  relevant: readonly string[],
  handed: ReadonlySet<string> = new Set(),
  options?: { general?: boolean },
): { text: string; shown: MountCard[] } {
  if (!skills.length) return { text: "", shown: [] };
  const byRef = new Map<string, MountCard>();
  const uniqueSkills: MountCard[] = [];
  for (const skill of skills) {
    if (byRef.has(skill.ref)) continue;
    byRef.set(skill.ref, skill);
    uniqueSkills.push(skill);
  }
  const relevantOrder: string[] = [];
  const relevantRefs = new Set<string>();
  for (const ref of relevant) {
    if (!byRef.has(ref) || relevantRefs.has(ref)) continue;
    relevantRefs.add(ref);
    relevantOrder.push(ref);
  }
  const handedSkills = uniqueSkills.filter((item) => handed.has(item.ref));
  const handedRefs = new Set(handedSkills.map((item) => item.ref));
  const relevantSkills = relevantOrder.filter((ref) => !handedRefs.has(ref)).map((ref) => byRef.get(ref)!);
  const placedRefs = new Set([...handedRefs, ...relevantSkills.map((item) => item.ref)]);
  const otherSkills = uniqueSkills.filter((item) => !placedRefs.has(item.ref));
  const format = (skill: MountCard) => {
    const boundaryText = compactBoundaries(skill.boundaries);
    const notFor = boundaryText ? ` · Not for: ${boundaryText}` : "";
    return `- ${skill.name} — ${skill.scope}${notFor} (${skill.id})${handedRefs.has(skill.ref) ? " · handed to you for this work" : ""}${relevantRefs.has(skill.ref) ? " · likely relevant now" : ""}`;
  };
  const lines: string[] = [];
  const shown: MountCard[] = [];
  for (const skill of handedSkills) {
    lines.push(format(skill));
    shown.push(skill);
  }
  const extras = [...relevantSkills, ...otherSkills];
  const maxExtras = options?.general ? GENERAL_FIRST_SCREEN : extras.length;
  let used = 0;
  let addedExtras = 0;
  for (const skill of extras) {
    if (addedExtras >= maxExtras) break;
    const line = format(skill);
    if (used + line.length > CATALOG_BUDGET) break;
    lines.push(line);
    shown.push(skill);
    used += line.length;
    addedExtras += 1;
  }
  const more = uniqueSkills.length - shown.length;
  const text = [
    "[Skills mounted on you: each line is a skill and when to use it. When a mounted skill matches the request, call skill_read to read its full SKILL.md before answering so you follow its exact methodology and checks; read its references or run its scripts only when its SKILL.md calls for them. Ignore skills that do not fit.]",
    ...lines,
    ...(more > 0 ? [`(${more} more mounted skills; find them with skill_search.)`] : []),
  ].join("\n");
  return { text, shown };
}

/** For a Work, the resolved assembly (`binding.mountSources`, falling back to `UnitInfoDoc.start.view.mounts` for
 * older Work) is the authority for the exact version's sources. A conversation uses the projection that supplied the
 * card. Older Work without source records keeps the source unknown. */
async function skillFactSource(api: DocumentReader, conversation: ConversationId, binding: Binding | undefined, context: Context) {
  const frozen = binding?.mounts && !binding.mountSources ? (await api.snapshot(UnitInfoDoc, conversation, context))?.start?.view.mounts : undefined;
  return (card: Pick<MountCard, "ref" | "sources">): JsonObject => {
    const handed = binding?.handed;
    const isHanded = Boolean(handed?.refs.includes(card.ref));
    const resolved = binding?.mountSources?.[card.ref];
    if (resolved?.length) {
      return { mount_sources: resolved, ...(isHanded ? { handed: true, by: handed!.by } : {}) };
    }
    const orgSources = binding?.mounts ? (frozen?.find(item => item.ref === card.ref)?.sources ?? []) : (card.sources ?? []);
    const sources = [...new Set([...(isHanded ? ["handed"] : []), ...orgSources])];
    return { ...(sources.length ? { mount_sources: sources } : {}), ...(isHanded ? { handed: true, by: handed!.by } : {}) };
  };
}

export function skillsExtension(
  engine: EngineClient,
  facts: WorkFactsWriter,
  words: RecallText = OWN_WORDS,
  hintsEnabled: (root?: string) => boolean = () => false,
) {
  // An exact reference must still match the version this execution has mounted.
  const resolve = async (binding: Binding | undefined, id: string, tool: string, api: ToolExecutionApi, context: Context): Promise<MountCard> => {
    const { skills } = await mounted(engine, binding);
    const card = skills.find((item) => item.ref === id || item.id === id || item.name.toLowerCase() === id.trim().toLowerCase());
    if (!card) {
      const site = await factSite(api, api.conversationId, context);
      facts.record({ ...site, kind: "refused", detail: { tool, requested: id.slice(0, 200), reason: "skill_not_mounted" } });
      throw new Error(`${id} is not a skill mounted on you. Mounted: ${skills.map((item) => item.id).join(", ") || "none"}. The user mounts skills on the Agents page.`);
    }
    return card;
  };
  // A part of a skill the agent opened, its instructions, a reference or a script it ran.
  const opened = async (api: ToolExecutionApi, binding: Binding | undefined, card: MountCard, detail: JsonObject, context: Context) => {
    if (binding?.trial) return;
    const source = await skillFactSource(api, api.conversationId, binding, context);
    facts.record({ ...(await factSite(api, api.conversationId, context)), kind: "read", asset_id: card.id, version: card.ref.split("@")[1] ?? null, detail: { ...detail, ...source(card) } });
  };
  return defineExtension({
    name: "skills",
    tools: [
      defineTool({
        name: "skill_read",
        description: "Read a skill mounted on you: its SKILL.md by default, or one of its files (references/<path>, scripts/<path>). Long text pages with offset.",
        parameters: Type.Object({ skill: Type.String({ description: "The mounted skill's id or exact reference" }), part: Type.Optional(Type.String()), offset: Type.Optional(Type.Integer({ minimum: 0 })) }),
        execute: async (args, api, context) => {
          const binding = await api.snapshot(BindingDoc, api.conversationId, context);
          const card = await resolve(binding, args.skill, "skill_read", api, context);
          const page = await engine.readSkill(card.ref, args.part, args.offset ?? 0, binding?.preview);
          await opened(api, binding, card, { part: page.part }, context);
          // Package files describe what exists; Studio owns the operation that runs them, including deferred loading.
          const scriptRunner = page.files.some((file) => file.startsWith("scripts/")) ? {
            tool: "skill_run", skill: card.ref,
            ...((await api.agent(context)).tools.some((tool) => tool.name === "find") ? { load_with: { tool: "find", arguments: { query: "skill_run", kinds: ["tool"] } } } : {}),
          } : undefined;
          return { output: [{ type: "text", text: JSON.stringify({ ...page, ...(scriptRunner ? { script_runner: scriptRunner } : {}) }) }], details: {
            skill: card.ref,
            ...(page.text.trim() ? { skill_read: { ref: page.skill, part: page.part, offset: args.offset ?? 0, sha256: createHash("sha256").update(page.text).digest("hex") } } : {}),
          } };
        },
      }),
      defineTool({
        name: "skill_search",
        description: "Capability lookup for reusable procedures (skills and method entries) mounted on you, by what the work needs.",
        parameters: Type.Object({ query: Type.String({ maxLength: 300 }) }),
        execute: async (args, api, context) => {
          const binding = await api.snapshot(BindingDoc, api.conversationId, context);
          const site = await factSite(api, api.conversationId, context);
          const useHints = hintsEnabled(site.root);
          const within = binding?.mounts
            ? { ids: dedupeMountRefs(binding.mounts, binding.handed?.refs), preview: binding.preview, hints: useHints }
            : { node: binding?.node ?? ROOT, preview: binding?.preview, hints: useHints };
          const recalled = await engine.recallAssetResult(args.query, SKILL_KINDS, 8, undefined, within);
          const cards = recalled.items;
          if (cards.length && !binding?.trial) {
            const source = await skillFactSource(api, api.conversationId, binding, context);
            facts.record(...cards.map((card) => ({ ...site, kind: "listed" as const, asset_id: card.ref.split("@")[0]!, version: card.ref.split("@")[1] ?? null, detail: { via: "search", ...source(card) } })));
          }
          const text = cards.length
            ? JSON.stringify(cards.map((card) => ({ id: card.ref.split("@")[0], name: card.name, when_to_use: card.scope, ...(card.boundaries?.length ? { not_for: card.boundaries } : {}) })))
            : recalled.retrieval.degraded
              ? "No matches were returned by the available capability-search paths."
              : "No mounted skill matches. This capability lookup searched the reusable procedures mounted on you for this query.";
          const output = [{ type: "text" as const, text }];
          if (recalled.retrieval.degraded) output.push({ type: "text", text: "Capability search was incomplete. Returned matches cover the available paths; an empty result does not establish absence." });
          return { output, details: { matches: cards.length, degraded: recalled.retrieval.degraded } };
        },
      }),
      defineTool({
        name: "skill_run",
        description:
          "Run a script of a skill mounted on you, when its SKILL.md says to: helper work such as parsing a file, formatting or checking a list, in a sandbox without network. Its output is not research evidence; returns, IC, costs and other research numbers come only from the engine's tools.",
        parameters: Type.Object({
          skill: Type.String(),
          script: Type.String({ description: "The declared script path, with or without its scripts/ package prefix" }),
          arguments: Type.Optional(Type.Array(Type.String(), { maxItems: 20 })),
          input: Type.Optional(Type.String({ maxLength: 200_000 })),
        }),
        execute: async (args, api, context) => {
          const binding = await api.snapshot(BindingDoc, api.conversationId, context);
          const card = await resolve(binding, args.skill, "skill_run", api, context);
          const result = await engine.runSkill({ skill: card.ref, script: args.script, arguments: args.arguments ?? [], input: args.input ?? "", ...(binding?.preview ? { proposal_id: binding.preview } : {}) }).catch(async (error) => {
            // An executed helper that failed was still used. A missing file or refused mount was not.
            if (error instanceof EngineError && error.code === "skill_script_failed") await opened(api, binding, card, { part: `scripts/${args.script}`, attempted: true, completed: false }, context);
            throw error;
          });
          await opened(api, binding, card, { part: `scripts/${result.script}`, ran: true, completed: true }, context);
          return { output: [{ type: "text", text: JSON.stringify(result) }], details: { skill: card.ref, script: args.script } };
        },
      }),
    ],
    sections: [
      section(
        "organization",
        async (input, context) => {
          const binding = await input.read.snapshot(BindingDoc, input.conversationId, context);
          try {
            const found = await mounted(engine, binding, AbortSignal.timeout(TIMEOUT_MS));
            return organizationSection(found.routing, found.reports, found.dispatchable, found.gated) || undefined;
          } catch (error) {
            log.warn("organization section skipped", errorFields(error));
            return undefined;
          }
        },
        { tag: false },
      ),
    ],
    hooks: [
      hook(ToolTask, {
        afterTool: async (call, result, api, context): Promise<undefined> => {
          // Public lookup boundaries only: the outer find owns its nested skill/agent searches, including on recovery.
          if (call.parent || result.isError || !["find", "skill_search"].includes(call.name)) return;
          const details = result.details as { matches?: number; degraded?: boolean; retrieval?: { degraded?: boolean }; capability?: { healthy: boolean; matches: number } } | undefined;
          const empty = call.name === "find" ? details?.capability?.healthy === true && details.capability.matches === 0 : details?.matches === 0 && !details.degraded && !details.retrieval?.degraded;
          if (!empty) return;
          try {
            const binding = await api.snapshot(BindingDoc, api.conversationId, context);
            if (binding?.trial || binding?.node === BUILDER || binding?.studyKind === "learning") return;
            const query = call.arguments.query;
            if (typeof query !== "string" || !query.trim()) return;
            const kinds = call.name === "skill_search" ? ["skill"] : Array.isArray(call.arguments.kinds) && call.arguments.kinds.length ? call.arguments.kinds : ["tool", "skill", "agent", "memory"];
            facts.record({ ...(await factSite(api, api.conversationId, context)), kind: "missed", detail: { tool: call.name, query, kinds } });
          } catch (error) {
            log.warn("capability miss not recorded", errorFields(error));
          }
        },
      }),
      hook(GenerationTask, {
        beforeRequest: async (request, api, context) => {
          const binding = await api.snapshot(BindingDoc, api.conversationId, context);
          const site = await factSite(api, api.conversationId, context);
          const useHints = hintsEnabled(site.root);
          const signal = AbortSignal.timeout(TIMEOUT_MS);
          let found: Given;
          try {
            found = await mounted(engine, binding, signal, useHints);
          } catch (error) {
            log.warn("skills skipped", errorFields(error));
            return undefined;
          }
          const asked = latestUserText(request.messages).trim();
          const dispatchCount = found.dispatchable
            ? found.dispatchable.filter((item) => item.id !== BUILDER).length
            : found.reports.filter((item) => item.id !== BUILDER).length;
          let relevant: string[] = [];
          let searchWords = asked.slice(0, 2000);
          if (asked && (found.skills.length || dispatchCount > FULL_REPORTS_THRESHOLD)) {
            searchWords = await words(asked.slice(0, 2000), site.root, site);
            if (found.skills.length) {
              const within = binding?.mounts
                ? { ids: dedupeMountRefs(binding.mounts, binding.handed?.refs), preview: binding.preview, hints: useHints }
                : { node: binding?.node ?? ROOT, preview: binding?.preview, hints: useHints };
              // Its own bound: the wait for the words is not the engine's.
              const cards = await engine.recallAssets(searchWords, SKILL_KINDS, RELEVANT, AbortSignal.timeout(TIMEOUT_MS), within, true).catch(() => []);
              relevant = cards.map((card) => card.ref);
            }
          }
          const baseSection = organizationSection(found.routing, found.reports, found.dispatchable, found.gated);
          const relevantReports = organizationRelevantNote(`${asked.slice(0, 600)} ${searchWords}`, found.reports, found.dispatchable);
          const catalog = skillCatalog(found.skills, relevant, new Set(binding?.handed?.refs ?? []), { general: Boolean(binding?.general) });
          const parts = [relevantReports, catalog.text];
          // The organization's routing, reports and handoffs were in this turn's context, at the version it was held to.
          if (baseSection && !binding?.trial) {
            const version = found.version !== undefined ? found.version : ((await api.snapshot(UnitInfoDoc, api.conversationId, context))?.organization ?? null);
            facts.record({ ...site, kind: "loaded", asset_id: "organization", version, detail: { routing: Boolean(found.routing), handoffs: (found.dispatchable ?? found.reports).filter((report) => report.handoff).length } });
          }
          // What the agent was shown this turn (the catalog's lines, not the skills left for skill_search); the engine
          // keeps each once per root request.
          if (catalog.shown.length && !binding?.trial) {
            const source = await skillFactSource(api, api.conversationId, binding, context);
            const relevantSet = new Set(relevant);
            facts.record(...catalog.shown.map((skill) => ({ ...site, kind: "listed" as const, asset_id: skill.id, version: skill.ref.split("@")[1] ?? null, detail: { ...(relevantSet.has(skill.ref) ? { relevant: true } : {}), ...source(skill) } })));
          }
          if (found.refused.length) {
            parts.push(`[Connectors${found.connectors ? ` mounted on you: ${found.connectors.join(", ") || "none"}` : ""}. These data tools are not available to you because their connector is not mounted: ${found.refused.map((name) => name.replaceAll(".", "_")).join(", ")}.]`);
          }
          const note = parts.filter(Boolean).join("\n\n");
          if (!note) return undefined;
          return { messages: [...request.messages, { role: "system", content: note, timestamp: Date.now() }] };
        },
      }),
    ],
  });
}
