import { assetFamily } from "../assets/kinds.ts";
import { NEEDS } from "./states.ts";
import { learning } from "../i18n/learning.ts";

const copy = learning.result;
/** A learning result names its exact proposals. A shared title or asset id is not a proposal identity. */
export type LearningCandidate = {
  id: string;
  source: string;
  standing: string;
  created?: number;
  candidate_version?: string;
  asset_id?: string;
  asset?: { kind?: string; name?: string };
  taken_back?: { at: number; reason: string } | null;
  reviews?: {
    passed: boolean;
    reviewer: string;
    findings: { verdict?: string; reasons?: string }[];
  }[];
};
export type LearningCandidateView = LearningCandidate & { conflicted: boolean };

export function learningCandidates(
  source: string,
  buckets: readonly (readonly LearningCandidate[])[],
): LearningCandidateView[] {
  const found = new Map<string, LearningCandidateView>();
  for (const item of buckets.flat()) {
    if (item.source !== source) continue;
    if (typeof item.id !== "string" || !item.id)
      throw Error(copy.noId);
    const previous = found.get(item.id);
    const conflicted = Boolean(
      previous?.conflicted ||
        (previous &&
          (previous.standing !== item.standing ||
            previous.candidate_version !== item.candidate_version ||
            Boolean(previous.taken_back) !== Boolean(item.taken_back))),
    );
    found.set(item.id, { ...item, conflicted });
  }
  return [...found.values()].sort(
    (a, b) => (a.created ?? 0) - (b.created ?? 0) || a.id.localeCompare(b.id),
  );
}

export function learningChangeType(kind?: string): string {
  return (
    (
      {
        agent: copy.type.agent,
        skill: copy.type.skill,
        custom_method: copy.type.customMethod,
        playbook: copy.type.playbook,
        organization: copy.type.organization,
        memory_entry: copy.type.memoryEntry,
        usercard: copy.type.usercard,
      } as Record<string, string>
    )[assetFamily(kind) ?? ""] ?? copy.type.other
  );
}

export function learningCandidateStatus(item: LearningCandidateView): string {
  if (item.conflicted)
    return copy.conflicted;
  if (item.taken_back) return copy.takenBack;
  return (
    (
      {
        preparing: copy.status.preparing,
        waiting: NEEDS.decision,
        adopted: copy.status.adopted,
        replaced: copy.status.replaced,
        declined: copy.status.declined,
        not_offered: copy.status.notOffered,
      } as Record<string, string>
    )[item.standing] ?? copy.status.unknown
  );
}
