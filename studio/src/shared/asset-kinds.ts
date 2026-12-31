// Canonical asset kinds and shared semantic classifications.
// Single source of truth: Python `raqs/contracts.py` (`ASSET_KINDS` & `AssetContent.kind`),
// verified 4-way bit-for-bit across Python contracts, asset_schema(), Studio TS, and Web TS
// by `tests/test_asset_kinds_contract.py`.

export const ASSET_KINDS = [
  "skill",
  "strategy",
  "optimizer",
  "agent",
  "playbook",
  "memory_entry",
  "usercard",
  "organization",
  "plugin",
  "custom_method",
] as const;

export type AssetKind = (typeof ASSET_KINDS)[number];

/** Mountable reusable procedures. */
export const SKILL_KINDS = ["skill"] as const satisfies readonly AssetKind[];
export type SkillKind = (typeof SKILL_KINDS)[number];
export const SKILL_KIND_SET: ReadonlySet<string> = new Set(SKILL_KINDS);

/** Asset kinds that learning may propose and evolve. */
export const LEARNED_KINDS_LIST = [
  "skill",
  "playbook",
  "memory_entry",
  "agent",
  "organization",
  "usercard",
] as const satisfies readonly AssetKind[];
export const LEARNED_KINDS: ReadonlySet<string> = new Set(LEARNED_KINDS_LIST);

/** Agent instruction/guidance assets. */
export const GUIDANCE_KINDS = ["playbook"] as const satisfies readonly AssetKind[];
export const GUIDANCE_KIND_SET: ReadonlySet<string> = new Set(GUIDANCE_KINDS);

/** Memory assets read directly by agents on turns (UserCard and memory entries). */
export const MEMORY_ASSET_KINDS = ["memory_entry", "usercard"] as const satisfies readonly AssetKind[];
export const MEMORY_ASSET_KIND_SET: ReadonlySet<string> = new Set(MEMORY_ASSET_KINDS);

export const isAssetKind = (value: unknown): value is AssetKind =>
  typeof value === "string" && (ASSET_KINDS as readonly string[]).includes(value);

export const isSkillKind = (value: unknown): value is SkillKind =>
  typeof value === "string" && SKILL_KIND_SET.has(value);

export const isLearnedKind = (value: unknown): boolean =>
  typeof value === "string" && LEARNED_KINDS.has(value);

export const isGuidanceKind = (value: unknown): boolean =>
  typeof value === "string" && GUIDANCE_KIND_SET.has(value);

export const isMemoryAssetKind = (value: unknown): boolean =>
  typeof value === "string" && MEMORY_ASSET_KIND_SET.has(value);
