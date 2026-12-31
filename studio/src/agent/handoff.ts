// Bounded read-only HandoffBrief projection and >4,096 Unicode code point immutable Artifact overflow (TDD-R4-ARCH-03).
// HandoffBrief is strictly a derived projection over PlanDoc + authoritative constraints (zero second writable table).

import { createHash } from "node:crypto";
import type { ChangeRequest, Plan, ReviewGap, StepStatus } from "./plan.ts";

/** Hard threshold in exact Unicode code points (NOT UTF-16 code units). */
export const HANDOFF_MAX_CODEPOINTS = 4096;
/** Hard UTF-8 byte cap (exact 4-byte ceiling for 4,096 Unicode code points) so oversized payloads spill cleanly (W3-Q-P2-01). */
export const HANDOFF_MAX_BYTES = 16_384;

export type BoundConstraint = {
  id: string;
  text: string;
  sourceRef: string;
  revision?: number;
  superseded?: boolean;
  retracted?: boolean;
};

export type HandoffStepSummary = {
  id: string;
  title: string;
  status: StepStatus;
  revision: number;
  dependsOn: string[];
  blockedBy: string[];
};

export type HandoffDeliverySummary = {
  step: string;
  summary: string;
  contentHash: string;
  evidence: string[];
  items: { id: string; ref: string; contentHash: string }[];
};

export type HandoffRequiredOriginal = {
  ref: string;
  fromStep: string;
  item?: string;
  contentHash?: string;
};

/** Pure derived read-only projection handed from coordinator/upstream to downstream units. */
export type HandoffBrief = {
  readonly kind: "handoff_brief";
  readonly planId: string;
  readonly revision: number;
  readonly goal: string;
  readonly constraints: readonly { id: string; text: string; sourceRef: string }[];
  readonly steps: readonly HandoffStepSummary[];
  readonly deliveries: readonly HandoffDeliverySummary[];
  readonly openChangeRequests: readonly ChangeRequest[];
  readonly openReviewGaps: readonly { step: string; gap: ReviewGap }[];
  readonly requiredOriginals: readonly HandoffRequiredOriginal[];
};

export type HandoffArtifactHandle = {
  spilled: true;
  handle: string;
  sha256: string;
  codePoints: number;
  bytes: number;
};

export type HandoffPayload =
  | { spilled: false; text: string; codePoints: number; bytes: number }
  | HandoffArtifactHandle;

export type ArtifactSpillWriter = (content: string, meta: { sha256: string; codePoints: number; bytes: number }) => Promise<string> | string;

/** Exact Unicode code point length (surrogate pairs count as 1 code point). */
export function codePointLength(text: string): number {
  let count = 0;
  for (const _cp of text) count += 1;
  return count;
}

/** Deterministic SHA-256 hex digest of UTF-8 text. */
export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Derive a read-only HandoffBrief from an active Plan and authoritative bound constraints.
 * - Excludes superseded or retracted constraints (keeps ONLY the latest authoritative binding per constraint id).
 * - Preserves every valid delivery with its SHA-256 contentHash, every open ChangeRequest and ReviewGap,
 *   and the deduplicated list of required original handles.
 */
export function buildHandoffBrief(
  plan: Plan,
  options: {
    constraints?: readonly BoundConstraint[];
    targetStep?: string;
  } = {},
): HandoffBrief {
  const latestConstraints = new Map<string, BoundConstraint>();
  for (const constraint of options.constraints ?? []) {
    if (constraint.retracted || constraint.superseded) {
      latestConstraints.delete(constraint.id);
      continue;
    }
    const existing = latestConstraints.get(constraint.id);
    if (!existing || (constraint.revision ?? 0) >= (existing.revision ?? 0)) {
      latestConstraints.set(constraint.id, constraint);
    }
  }

  const liveSteps = plan.steps.filter((step) => step.status !== "dropped");
  const openChangeRequests: ChangeRequest[] = [];
  const openReviewGaps: { step: string; gap: ReviewGap }[] = [];

  for (const cr of plan.openChangeRequests ?? []) {
    if (cr.status === "open") openChangeRequests.push({ ...cr });
  }
  for (const step of liveSteps) {
    for (const cr of step.changeRequests ?? []) {
      if (cr.status === "open" && !openChangeRequests.some((existing) => existing.id === cr.id)) {
        openChangeRequests.push({ ...cr });
      }
    }
    if (step.reviewGap) {
      openReviewGaps.push({ step: step.id, gap: { ...step.reviewGap } });
    }
  }

  const steps: HandoffStepSummary[] = liveSteps.map((step) => {
    const blockedBy: string[] = [];
    if (step.mandatoryReview?.required && step.mandatoryReview.state !== "approved") {
      blockedBy.push(`mandatory_review:${step.mandatoryReview.reviewer}:${step.mandatoryReview.state}`);
    }
    for (const cr of step.changeRequests ?? []) {
      if (cr.status === "open" && cr.severity === "blocking") blockedBy.push(`change_request:${cr.id}`);
    }
    if (step.reviewGap) blockedBy.push(`review_gap:${step.reviewGap.kind}`);
    return {
      id: step.id,
      title: step.title,
      status: step.status,
      revision: step.revision,
      dependsOn: [...step.dependsOn],
      blockedBy,
    };
  });

  const deliveries: HandoffDeliverySummary[] = [];
  const requiredOriginals: HandoffRequiredOriginal[] = [];
  const seenOriginals = new Set<string>();

  for (const step of liveSteps) {
    if (!step.delivery || (step.status !== "delivered" && step.status !== "partial")) continue;
    const contentHash =
      step.delivery.contentHash ??
      sha256Text(JSON.stringify({ summary: step.delivery.summary, evidence: step.delivery.evidence, items: step.delivery.items ?? [] }));
    const items = (step.delivery.items ?? []).map((item) => ({
      id: item.id,
      ref: item.ref,
      contentHash: item.contentHash ?? sha256Text(JSON.stringify({ id: item.id, ref: item.ref, summary: item.summary })),
    }));
    deliveries.push({
      step: step.id,
      summary: step.delivery.summary,
      contentHash,
      evidence: [...step.delivery.evidence],
      items,
    });
    for (const item of items) {
      const key = `${step.id}:${item.id}:${item.ref}`;
      if (!seenOriginals.has(key)) {
        seenOriginals.add(key);
        requiredOriginals.push({ ref: item.ref, fromStep: step.id, item: item.id, contentHash: item.contentHash });
      }
    }
    for (const ref of step.delivery.evidence) {
      const key = `${step.id}::${ref}`;
      if (!seenOriginals.has(key)) {
        seenOriginals.add(key);
        requiredOriginals.push({ ref, fromStep: step.id, contentHash });
      }
    }
  }

  return Object.freeze({
    kind: "handoff_brief" as const,
    planId: plan.id,
    revision: plan.revision,
    goal: plan.goal,
    constraints: [...latestConstraints.values()].map(({ id, text, sourceRef }) => ({ id, text, sourceRef })),
    steps,
    deliveries,
    openChangeRequests,
    openReviewGaps,
    requiredOriginals,
  });
}

/**
 * Spill handoff text exceeding `maxCodePoints` (default 4,096 Unicode code points) into an immutable Artifact.
 * NEVER silently truncates content: hands off ONLY the immutable artifact handle + sha256 + length metadata.
 */
export async function spillOversizedHandoff(
  text: string,
  persistArtifact: ArtifactSpillWriter,
  maxCodePoints = HANDOFF_MAX_CODEPOINTS,
  maxBytes = HANDOFF_MAX_BYTES,
): Promise<HandoffPayload> {
  const codePoints = codePointLength(text);
  const bytes = Buffer.byteLength(text, "utf8");
  if (codePoints <= maxCodePoints && bytes <= maxBytes) {
    return { spilled: false, text, codePoints, bytes };
  }
  const sha256 = sha256Text(text);
  const handle = await persistArtifact(text, { sha256, codePoints, bytes });
  return {
    spilled: true,
    handle,
    sha256,
    codePoints,
    bytes,
  };
}

/** Render a HandoffBrief cleanly into text, spilling to an immutable Artifact if > 4,096 Unicode code points. */
export async function renderHandoffBriefPayload(
  brief: HandoffBrief,
  persistArtifact: ArtifactSpillWriter,
  maxCodePoints = HANDOFF_MAX_CODEPOINTS,
): Promise<{ text: string; payload: HandoffPayload }> {
  const lines: string[] = [
    `[HandoffBrief ${brief.planId}@r${brief.revision}] Goal: ${brief.goal}`,
  ];
  if (brief.constraints.length) {
    lines.push("Authoritative constraints:");
    for (const c of brief.constraints) lines.push(`- (${c.id}, ref ${c.sourceRef}) ${c.text}`);
  }
  if (brief.steps.length) {
    lines.push("Steps:");
    for (const s of brief.steps) {
      lines.push(`- ${s.id} [${s.status}@r${s.revision}]: ${s.title}${s.blockedBy.length ? ` (blocked: ${s.blockedBy.join(", ")})` : ""}`);
    }
  }
  if (brief.deliveries.length) {
    lines.push("Valid deliveries:");
    for (const d of brief.deliveries) {
      lines.push(`- ${d.step} (sha256:${d.contentHash}): ${d.summary}`);
    }
  }
  if (brief.openChangeRequests.length) {
    lines.push("Open change requests:");
    for (const cr of brief.openChangeRequests) {
      lines.push(`- ${cr.id} [${cr.severity}] on ${cr.targetStep} by ${cr.reviewer}: ${cr.summary}`);
    }
  }
  if (brief.requiredOriginals.length) {
    lines.push("Required originals:");
    for (const orig of brief.requiredOriginals) {
      lines.push(`- ${orig.ref} (from ${orig.fromStep}${orig.contentHash ? `, sha256:${orig.contentHash}` : ""})`);
    }
  }
  const raw = lines.join("\n");
  const payload = await spillOversizedHandoff(raw, persistArtifact, maxCodePoints);
  if (payload.spilled) {
    return {
      text: `[HandoffBrief ${brief.planId}@r${brief.revision} spilled to immutable artifact: handle=${payload.handle} sha256=${payload.sha256} codePoints=${payload.codePoints} bytes=${payload.bytes}. Read the full original via handle; never assume truncation.]`,
      payload,
    };
  }
  return { text: payload.text, payload };
}
