// Shared list/detail reading must not load a route merely to find its proposed next versions.
import type { Proposal } from "../assets/Assets.tsx";

export const nextVersions = (proposals: readonly Proposal[], id: string) => proposals.filter((item) => item.asset_id === id && item.parent);
