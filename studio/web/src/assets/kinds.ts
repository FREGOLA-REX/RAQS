// Display families of stored assets, aligned 1:1 with canonical `ASSET_KINDS` in `shared/asset-kinds.ts`.
import { ASSET_KINDS, SKILL_KIND_SET, type AssetKind } from "../../../src/shared/asset-kinds.ts";
import { assets as copy } from "../i18n/assets.ts";

export { ASSET_KINDS };
export const SKILL: ReadonlySet<string> = SKILL_KIND_SET;
export const assetFamily = (kind?: string): string | undefined => (SKILL.has(kind ?? "") ? "skill" : kind);
export const KIND: Record<AssetKind, string> = {
  skill: copy.kinds.skill,
  strategy: copy.kinds.strategy,
  optimizer: copy.kinds.optimizer,
  agent: copy.kinds.agent,
  playbook: copy.kinds.playbook,
  memory_entry: copy.kinds.memory_entry,
  usercard: copy.kinds.usercard,
  organization: copy.kinds.organization,
  plugin: copy.kinds.plugin,
  custom_method: copy.kinds.custom_method,
};
