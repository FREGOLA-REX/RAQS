// Bounded AuditProjection export (<= 220 lines, <= 18 KiB UTF-8) with RFC 7617 secret redaction (TDD-R4-ARCH-03).

import { buildHandoffBrief, type BoundConstraint } from "./handoff.ts";
import type { Plan } from "./plan.ts";

export const AUDIT_EXPORT_MAX_LINES = 220;
export const AUDIT_EXPORT_MAX_BYTES = 18 * 1024; // 18 KiB UTF-8

const REDACTED = "[REDACTED]";

/**
 * Determine whether a standalone token after `Basic ` is a real RFC 7617 Base64 credential
 * rather than ordinary English prose (e.g. "Basic validation.", "Basic TypeScript check passed.",
 * "Basic JavaScript/TypeScript check", "Basic read/write check").
 */
function isStandaloneBasicCredential(token: string): boolean {
  // Never false-positive on slash-separated pure English word pairs like "JavaScript/TypeScript" or "read/write".
  if (/^[A-Za-z]+(?:\/[A-Za-z]+)+$/.test(token)) return false;

  // Reject impossible Base64 lengths (length % 4 === 1 cannot be valid Base64).
  if (token.length < 8 || token.length % 4 === 1) return false;

  // Check Base64 decoding for RFC 7617 `userid:password` payload (contains printable ASCII with `:`).
  try {
    const padded = token.length % 4 === 0 ? token : token + "=".repeat(4 - (token.length % 4));
    const decoded = Buffer.from(padded, "base64");
    const reencoded = decoded.toString("base64").replace(/=+$/, "");
    const stripped = token.replace(/=+$/, "");
    if (reencoded === stripped) {
      const ascii = decoded.toString("utf8");
      const printable = ascii.length >= 4 && /^[\x20-\x7e]+$/.test(ascii);
      if (printable && ascii.includes(":")) return true;
    }
  } catch {
    // Ignore decode failure and fall through to structural checks.
  }

  // Explicit Base64 `=` / `==` padding on a valid Base64 token is a strong credential marker.
  if (/^[A-Za-z0-9+/]{8,}={1,2}$/.test(token) && token.length % 4 === 0) return true;

  // Mixed alphanumeric + digit/symbol Base64 token (not pure letters) of length >= 10.
  if (token.length >= 10 && /[0-9]/.test(token) && /[A-Za-z]/.test(token) && /^[A-Za-z0-9+/]+$/.test(token)) {
    return true;
  }

  return false;
}

/**
 * RFC 7617 + Bearer + API-key redaction with zero false positives on normal English prose.
 */
export function redactSecretsRfc7617(input: string): string {
  let out = input;

  // 1a) Explicit Authorization: Digest headers (redact entire Digest parameter list to end-of-line)
  out = out.replace(/(\bAuthorization\s*:\s*Digest\s+)([^\r\n]+)/gi, `$1${REDACTED}`);

  // 1b) Explicit Authorization headers (Bearer / Basic / Token / ApiKey)
  out = out.replace(
    /(\bAuthorization\s*:\s*)(Bearer|Basic|Token|ApiKey)\s+([^\s,;]+)/gi,
    (_m, prefix: string, scheme: string) => `${prefix}${scheme} ${REDACTED}`,
  );

  // 2) Standalone Bearer tokens
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g, `Bearer ${REDACTED}`);

  // 3) Standalone RFC 7617 Basic <base64-token> with strict English-prose guard
  out = out.replace(/\bBasic\s+([A-Za-z0-9+/]{8,}={0,2})(?![A-Za-z0-9+/=])/g, (match, token: string) =>
    isStandaloneBasicCredential(token) ? `Basic ${REDACTED}` : match,
  );

  // 4) URL userinfo credentials, provider API keys, PATs, JSON & quoted credentials, and unquoted key=value secrets
  out = out.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)([^/\s@:]+):([^/\s@]+)@/gi, `$1${REDACTED}@`);
  out = out.replace(/\bsk-(?:live-|test-|proj-|ant-)?[A-Za-z0-9_-]{12,}\b/g, REDACTED);
  out = out.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g, REDACTED);
  out = out.replace(/\b(x-api-key\s*:\s*)([^\s,;]+)/gi, `$1${REDACTED}`);
  out = out.replace(
    /((?:["'`])(?:api[_-]?key|access[_-]?token|secret[_-]?key|client[_-]?secret|refresh[_-]?token|auth[_-]?token|password|passwd)(?:["'`])\s*:\s*)(["'`])((?:\\.|(?!\2)[^\\\r\n])*)\2/gi,
    `$1$2${REDACTED}$2`,
  );
  out = out.replace(
    /(\b(?:api[_-]?key|access[_-]?token|secret[_-]?key|client[_-]?secret|refresh[_-]?token|auth[_-]?token|password|passwd)\s*[=:]\s*)(["'`])((?:\\.|(?!\2)[^\\\r\n])*)\2/gi,
    `$1$2${REDACTED}$2`,
  );
  out = out.replace(
    /(\b(?:api[_-]?key|access[_-]?token|secret[_-]?key|client[_-]?secret|refresh[_-]?token|auth[_-]?token|password|passwd)\s*[=:]\s*)([^\s,;'"`}\]]+)/gi,
    `$1${REDACTED}`,
  );

  return out;
}

export type AuditProjectionOptions = {
  constraints?: readonly BoundConstraint[];
  cohortGateSummary?: string;
  icMemoNotes?: readonly string[];
  maxLines?: number;
  maxBytes?: number;
};

export type AuditProjection = {
  readonly markdown: string;
  readonly lines: number;
  readonly bytes: number;
  readonly truncated: boolean;
  readonly planId: string;
  readonly revision: number;
};

/**
 * Build a bounded, RFC 7617-redacted read-only AuditProjection export for IC review & audit trails.
 * Strictly guarantees `lines <= maxLines (220)` AND `Buffer.byteLength(markdown, "utf8") <= maxBytes (18 KiB)`.
 */
export function buildAuditProjection(plan: Plan, options: AuditProjectionOptions = {}): AuditProjection {
  const maxLines = Math.min(options.maxLines ?? AUDIT_EXPORT_MAX_LINES, AUDIT_EXPORT_MAX_LINES);
  const maxBytes = Math.min(options.maxBytes ?? AUDIT_EXPORT_MAX_BYTES, AUDIT_EXPORT_MAX_BYTES);
  const brief = buildHandoffBrief(plan, { constraints: options.constraints });

  const rawLines: string[] = [
    `# Audit Projection: ${plan.id} (rev ${plan.revision})`,
    "",
    `- Goal: ${brief.goal}`,
    `- State: ${plan.state}`,
    ...(options.cohortGateSummary ? [`- Cohort Gate: ${options.cohortGateSummary}`] : []),
    "",
    "## Bound Constraints",
    ...(brief.constraints.length
      ? brief.constraints.map((c) => `- [${c.id}] (${c.sourceRef}) ${c.text}`)
      : ["- None"]),
    "",
    "## Steps & Review Gates",
    ...plan.steps
      .filter((s) => s.status !== "dropped")
      .flatMap((step) => {
        const rows = [
          `- **${step.id}** (${step.status}@r${step.revision}): ${step.title}`,
        ];
        if (step.delivery?.contentHash) {
          rows.push(`  - Delivery sha256: \`${step.delivery.contentHash}\` — ${step.delivery.summary}`);
        }
        if (step.mandatoryReview?.required) {
          rows.push(
            `  - Mandatory review (${step.mandatoryReview.reviewer}): ${step.mandatoryReview.state}${step.mandatoryReview.reason ? ` — ${step.mandatoryReview.reason}` : ""}`,
          );
        }
        for (const att of step.attestations ?? []) {
          rows.push(
            `  - Attestation (${att.reviewer}): ${att.state} on \`${att.contentHash.slice(0, 16)}\`${att.reviewMode ? ` [${att.reviewMode}]` : ""}`,
          );
        }
        return rows;
      }),
    "",
    "## Open Change Requests & Review Gaps",
    ...(brief.openChangeRequests.length
      ? brief.openChangeRequests.map(
          (cr) => `- [${cr.severity}] ${cr.id} (${cr.targetStep}, by ${cr.reviewer}): ${cr.summary}`,
        )
      : ["- Open change requests: 0"]),
    ...(brief.openReviewGaps.length
      ? brief.openReviewGaps.map(
          ({ step, gap }) => `- [gap:${gap.kind}] ${step} (by ${gap.reviewer}): ${gap.reason}`,
        )
      : ["- Open review gaps: 0"]),
    "",
    "## Required Originals",
    ...(brief.requiredOriginals.length
      ? brief.requiredOriginals.map(
          (orig) => `- ${orig.ref} (from ${orig.fromStep}${orig.contentHash ? `, sha256:${orig.contentHash.slice(0, 16)}` : ""})`,
        )
      : ["- None"]),
  ];

  if (options.icMemoNotes?.length) {
    rawLines.push("", "## IC Committee Notes");
    for (const note of options.icMemoNotes) rawLines.push(`- ${note}`);
  }

  // Redact every line cleanly before measuring/bounding.
  const redactedLines = rawLines.flatMap((line) => redactSecretsRfc7617(line).split("\n"));

  // Enforce strict <= maxLines AND <= maxBytes UTF-8 bounds.
  const kept: string[] = [];
  let truncated = false;
  let usedBytes = 0;
  const trailerReserve = 96; // room for truncation notice line

  for (let i = 0; i < redactedLines.length; i += 1) {
    let line = redactedLines[i]!;
    const remainingLines = redactedLines.length - i;
    const willNeedTrailer = remainingLines > 1;
    const lineLimit = willNeedTrailer ? maxLines - 1 : maxLines;
    if (kept.length >= lineLimit) {
      truncated = true;
      break;
    }
    const separatorBytes = kept.length > 0 ? 1 : 0;
    const budgetForLine = maxBytes - usedBytes - separatorBytes - (willNeedTrailer ? trailerReserve : 0);
    if (budgetForLine <= 0) {
      truncated = true;
      break;
    }
    if (Buffer.byteLength(line, "utf8") > budgetForLine) {
      // Truncate on UTF-8 codepoint boundary safely without breaking multi-byte characters.
      let clipped = "";
      for (const ch of line) {
        const next = clipped + ch;
        if (Buffer.byteLength(next, "utf8") + 3 > budgetForLine) break;
        clipped = next;
      }
      line = `${clipped}...`;
      truncated = true;
    }
    kept.push(line);
    usedBytes += separatorBytes + Buffer.byteLength(line, "utf8");
    if (truncated) break;
  }

  if (truncated) {
    const omitted = Math.max(1, redactedLines.length - kept.length);
    const notice = `... [bounded audit projection: ${omitted} line(s) omitted to stay within ${maxLines} lines / ${maxBytes} bytes]`;
    while (
      kept.length > 0 &&
      (kept.length + 1 > maxLines || Buffer.byteLength([...kept, notice].join("\n"), "utf8") > maxBytes)
    ) {
      kept.pop();
    }
    kept.push(notice);
  }

  const markdown = kept.join("\n");
  return {
    markdown,
    lines: kept.length,
    bytes: Buffer.byteLength(markdown, "utf8"),
    truncated,
    planId: plan.id,
    revision: plan.revision,
  };
}
