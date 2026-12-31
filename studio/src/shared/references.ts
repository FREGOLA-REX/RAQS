// Canonical RAQS object and evidence handle grammar shared across Studio gateway, Markdown formatting,
// Evidence inspection, Artifact pages, ReportAudit, and client routing.
import { parseWorkFileRef, parseWorkResultRef } from "./work-result.ts";

/** Study IDs require at least one digit so plain English compounds like "study-schema" are never hijacked. */
export const STUDY_ID = "study-(?=[A-Za-z0-9_-]*[0-9])[A-Za-z0-9_-]{6,80}";
/** Explicit Markdown link target for any agent id (including non-digit plugin agent slugs like agent-quant-reviewer). */
export const AGENT_LINK_ID = "agent-[a-z0-9-]{3,60}";
/** Bare prose agent IDs require built-in agent-builder, a digit, or an explicit @sha version to avoid English words like "agent-level". */
export const AGENT_BARE_ID = "agent-(?:builder|(?=[a-z0-9-]*[0-9])[a-z0-9-]{3,60})";
export const RUN_ID = "run-[0-9a-f]{24}";
export const DATA_ID = "data-[0-9a-f]{20}";
export const ART_ID = "art-[0-9a-f]{24}";
export const OUTPUT_ID = "output-[0-9a-f]{16}";
export const FACTOR_ID = "factor-[0-9a-f]{16}";
export const STRATEGY_ID = "strategy-[0-9a-f]{12,24}";
export const PROJECT_ID = "project-[0-9a-f]{12}";
export const WORK_REF = "work:[1-9][0-9]*\\/u[1-9][0-9]*@[1-9][0-9]*(?:#file=(?:0|[1-9][0-9]*))?";
export const SECTION_SUFFIX = ":[A-Za-z0-9_~./%+-]+(?:\\[\\d+:\\d+\\])?";

const RUN_EXACT_RE = new RegExp(`^${RUN_ID}$`);
const ENGINE_OWNED_HEAD_RE = new RegExp(`^(?:${ART_ID}|${RUN_ID}|${DATA_ID}|${FACTOR_ID}|${STRATEGY_ID})(?:$|:)`);
const ENGINE_EVIDENCE_RE = new RegExp(
  `^((?:${ART_ID}|${RUN_ID}|${DATA_ID}|${STUDY_ID}))(?::([^\\[]+)(?:\\[(\\d+):(\\d+)\\])?)?$`,
);
const ORIGINAL_EVIDENCE_RE = new RegExp(
  `^(?:${ART_ID}(?:${SECTION_SUFFIX})?|${RUN_ID}(?:${SECTION_SUFFIX})?|(?:${STUDY_ID}|${DATA_ID})${SECTION_SUFFIX})$`,
);

export type EngineEvidenceKind = "art" | "run" | "data" | "study";

export type ParsedEngineEvidenceRef = {
  head: string;
  kind: EngineEvidenceKind;
  section?: string;
  start?: number;
  end?: number;
};

export function parseRunId(value: string): string | undefined {
  return RUN_EXACT_RE.test(value) ? value : undefined;
}

export function isEngineOwnedHandle(handle: string): boolean {
  return ENGINE_OWNED_HEAD_RE.test(handle);
}

/** Parses an engine artifact, run, dataset, or study reference with optional :section[start:end] slice. */
export function parseEngineEvidenceRef(reference: string): ParsedEngineEvidenceRef | undefined {
  const match = ENGINE_EVIDENCE_RE.exec(reference);
  if (!match) return undefined;
  const head = match[1]!;
  const kind = head.slice(0, head.indexOf("-")) as EngineEvidenceKind;
  const section = match[2];
  const start = match[3] !== undefined ? Number(match[3]) : undefined;
  const end = match[4] !== undefined ? Number(match[4]) : undefined;
  return {
    head,
    kind,
    ...(section ? { section } : {}),
    ...(start !== undefined && Number.isSafeInteger(start) ? { start } : {}),
    ...(end !== undefined && Number.isSafeInteger(end) ? { end } : {}),
  };
}

/** Handles that open in the in-place Evidence reader when not resolved to a visual page target. */
export function isOriginalEvidenceHandle(handle: string): boolean {
  return ORIGINAL_EVIDENCE_RE.test(handle)
    || Boolean(parseWorkResultRef(handle))
    || Boolean(parseWorkFileRef(handle));
}
