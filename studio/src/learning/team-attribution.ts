import { createHash } from "node:crypto";

export type IndependentScores = {
  evidence: string;
  scores: readonly { entry: string; sha256: string; score: number }[];
};

/** A selection loss needs a separate judgment of every exact answer available to the selector. */
export function selectionAttribution(candidates: readonly { id: string; text: string }[], selected?: string, independent?: IndependentScores) {
  if (!independent) return { status: "unknown", reason: "No independent scores for the exact selection set were captured." } as const;
  if (!selected || !candidates.some(candidate => candidate.id === selected)) {
    return { status: "unknown", reason: "The record does not select a version from the evaluated set." } as const;
  }
  const byEntry = new Map(independent.scores.map(score => [score.entry, score]));
  if (!independent.evidence.trim() || independent.scores.length !== candidates.length || byEntry.size !== candidates.length) {
    return { status: "unknown", reason: "The independent grades do not uniquely cover the selection set." } as const;
  }
  if (!candidates.every(candidate => {
    const graded = byEntry.get(candidate.id);
    return graded && Number.isFinite(graded.score) && graded.sha256 === createHash("sha256").update(candidate.text).digest("hex");
  })) return { status: "unknown", reason: "The independent grades belong to a different set or version." } as const;
  const selectedScore = byEntry.get(selected)!.score;
  const oracle = Math.max(...independent.scores.map(item => item.score));
  return { status: "measured", evidence: independent.evidence, selected, oracle, loss: oracle - selectedScore, selected_score: selectedScore } as const;
}
