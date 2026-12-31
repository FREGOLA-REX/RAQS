// Single-exit readable preview formatter for Studio cards, artifact rows, and process timelines.
// Turns raw JSON payloads, Markdown blocks, and long prose into concise boundary-clipped text with "…".

const NARRATIVE_KEYS = [
  "summary",
  "conclusion",
  "verdict",
  "message",
  "description",
  "headline",
  "title",
  "reason",
  "detail",
  "rationale",
  "text",
  "result",
  "error",
  "note",
] as const;

const LOW_SIGNAL_KEYS = new Set([
  "id",
  "sha256",
  "hash",
  "content_hash",
  "contentHash",
  "artifact_id",
  "artifactId",
  "run_id",
  "runId",
  "task_id",
  "taskId",
  "study_id",
  "studyId",
  "revision",
  "timestamp",
  "created",
  "created_at",
  "at",
]);

function humanizeKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function summarizeJsonValue(value: unknown, depth = 0): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value.trim();
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  if (typeof value === "boolean") return value ? "true" : "false";

  if (Array.isArray(value)) {
    if (value.length === 0) return "";
    const parts: string[] = [];
    for (const item of value.slice(0, 3)) {
      const text = summarizeJsonValue(item, depth + 1);
      if (text) parts.push(text);
    }
    if (parts.length === 0) return `${value.length} items`;
    const joined = parts.join(depth === 0 ? " · " : ", ");
    return value.length > 3 ? `${joined} (+${value.length - 3} more)` : joined;
  }

  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;

    // 1. Prefer top-level narrative fields directly.
    let titleText = "";
    let bodyText = "";
    for (const key of NARRATIVE_KEYS) {
      const candidate = obj[key];
      if (typeof candidate === "string" && candidate.trim()) {
        if (key === "title" || key === "headline") {
          if (!titleText) titleText = candidate.trim();
        } else if (!bodyText) {
          bodyText = candidate.trim();
        }
      }
    }
    if (bodyText) {
      return titleText && !bodyText.toLowerCase().startsWith(titleText.toLowerCase())
        ? `${titleText} — ${bodyText}`
        : bodyText;
    }
    if (titleText) return titleText;

    // 2. Check common nested narrative containers (e.g. report.verdict, delivery.summary).
    for (const container of ["report", "delivery", "acceptance", "data", "output", "metrics"]) {
      const nested = obj[container];
      if (nested && typeof nested === "object" && !Array.isArray(nested) && depth < 2) {
        const extracted = summarizeJsonValue(nested, depth + 1);
        if (extracted) return extracted;
      }
    }

    // 3. Fall back to compact human-readable key-value pairs, prioritizing informative keys.
    const entries = Object.entries(obj).filter(([, v]) => v !== null && v !== undefined && v !== "");
    const primary = entries.filter(([k]) => !LOW_SIGNAL_KEYS.has(k));
    const chosen = (primary.length > 0 ? primary : entries).slice(0, 4);
    const pairs: string[] = [];
    for (const [key, val] of chosen) {
      let rendered = "";
      if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
        rendered = String(val).trim();
      } else if (Array.isArray(val)) {
        rendered = val.length === 1 ? summarizeJsonValue(val[0], depth + 1) : `${val.length} items`;
      } else if (val && typeof val === "object" && depth < 1) {
        rendered = summarizeJsonValue(val, depth + 1);
      }
      if (rendered) pairs.push(`${humanizeKey(key)}: ${rendered}`);
    }
    return pairs.join(" · ");
  }

  return "";
}

function tryExtractJsonSummary(text: string): string | null {
  const trimmed = text.trim();
  const fenced = /^```(?:json|JSON)?\s*\n([\s\S]*?)\n```\s*$/.exec(trimmed);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  if (!(candidate.startsWith("{") || candidate.startsWith("["))) return null;

  try {
    const parsed: unknown = JSON.parse(candidate);
    if (parsed !== null && typeof parsed === "object") {
      const summarized = summarizeJsonValue(parsed);
      if (summarized) return summarized;
    }
  } catch {
    // Handle upstream-truncated JSON fragments cleanly instead of exposing raw brace/quote soup.
    for (const key of NARRATIVE_KEYS) {
      const match = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)+)"`).exec(candidate);
      if (match?.[1]) {
        try {
          const decoded = JSON.parse(`"${match[1]}"`) as string;
          if (decoded.trim()) return decoded.trim();
        } catch {
          if (match[1].trim()) return match[1].trim();
        }
      }
    }
  }
  return null;
}

function stripMarkdown(raw: string): string {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  const cleanedLines: string[] = [];

  for (const original of lines) {
    const trimmed = original.trim();
    if (!trimmed) continue;
    // Drop code-fence markers and pure horizontal rules / Markdown table separator rows.
    if (/^```/.test(trimmed)) continue;
    if (/^[-*_]{3,}$/.test(trimmed)) continue;
    if (/^\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?$/.test(trimmed)) continue;

    let line = trimmed;
    // Convert table rows into clean middot-separated values.
    if (line.startsWith("|") && line.endsWith("|") && line.length > 2) {
      const cells = line
        .slice(1, -1)
        .split("|")
        .map((c) => c.trim())
        .filter(Boolean);
      line = cells.join(" · ");
    } else {
      // Strip leading heading, blockquote, and list markers.
      line = line
        .replace(/^#{1,6}\s+/, "")
        .replace(/^(?:>\s*)+/, "")
        .replace(/^[-*+]\s+\[[ xX]\]\s+/, "")
        .replace(/^[-*+]\s+/, "")
        .replace(/^\d+[.)]\s+/, "");
    }

    // Inline Markdown cleanup while preserving identifiers like `holdout_uses` or `net_return`.
    line = line
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/__([^_]+)__/g, "$1")
      .replace(/~~([^~]+)~~/g, "$1")
      .replace(/(^|[\s([{"'“‘])\*([^*\n]+)\*(?=$|[\s.,;:!?)\]}"'”’])/g, "$1$2")
      .replace(/(^|[\s([{"'“‘])_([^_\n]+)_(?=$|[\s.,;:!?)\]}"'”’])/g, "$1$2")
      .replace(/\\([\\`*_{}[\]()#+\-.!|])/g, "$1")
      .trim();

    if (line) cleanedLines.push(line);
  }

  return cleanedLines.join(" ").replace(/\s+/g, " ").trim();
}

function isSentenceBoundary(text: string, idx: number): boolean {
  const ch = text[idx];
  if (ch === "。" || ch === "！" || ch === "？" || ch === "；") return true;
  if (ch === "!" || ch === "?" || ch === ";") {
    const next = text[idx + 1];
    return !next || /\s/.test(next);
  }
  if (ch === ".") {
    const prev = idx > 0 ? (text[idx - 1] ?? "") : "";
    const next = text[idx + 1] ?? "";
    // Avoid splitting decimals like 0.50 or 2.3e-8.
    if (/\d/.test(prev) && /\d/.test(next)) return false;
    return !next || /\s/.test(next);
  }
  return false;
}

function clipAtBoundary(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  if (maxLen <= 1) return "…";

  const limit = maxLen - 1;
  const head = text.slice(0, limit);
  const nextChar = text[limit] ?? "";
  const minSentencePos = Math.floor(limit * 0.55);
  const minWordPos = Math.floor(limit * 0.4);

  // 1. Prefer a natural sentence boundary when enough of the preview is already filled.
  for (let i = limit - 1; i >= minSentencePos; i--) {
    if (isSentenceBoundary(text, i)) {
      const candidate = text.slice(0, i).replace(/[\s.,;:!?。，；：！？\-–—/|(\[{]+$/, "").trim();
      if (candidate.length >= minWordPos) return `${candidate}…`;
    }
  }

  // 2. If the cut lands cleanly right before whitespace or punctuation, keep the complete word.
  if (/[\s,;:.!?。，；：！？、·]/.test(nextChar)) {
    const candidate = head.replace(/[\s,;:\-–—/|(\[{]+$/, "").trim();
    if (candidate) return `${candidate}…`;
  }

  // 3. Back up to the nearest word or CJK clause boundary so we never split mid-word.
  for (let i = limit - 1; i >= minWordPos; i--) {
    const ch = head[i]!;
    if (/\s/.test(ch)) {
      const candidate = head.slice(0, i).replace(/[\s,;:\-–—/|(\[{]+$/, "").trim();
      if (candidate) return `${candidate}…`;
    }
    if (/[，、；：。）》】·]/.test(ch)) {
      const candidate = head.slice(0, i).replace(/[\s,;:\-–—/|(\[{]+$/, "").trim();
      if (candidate) return `${candidate}…`;
    }
  }

  // 4. For unbroken CJK text or a single long token without whitespace, clip cleanly within budget.
  const fallback = head.replace(/[\s,;:\-–—/|(\[{]+$/, "").trim();
  return `${fallback || head}…`;
}

/**
 * Format raw task/output/process text into a clean single-line readable preview.
 * - Extracts human-readable summaries from JSON objects/arrays instead of dumping raw JSON soup.
 * - Strips Markdown syntax cleanly while preserving readable phrasing and identifiers.
 * - Clips at sentence or word boundaries with "…" so previews never end mid-word or mid-JSON.
 */
export function formatReadablePreview(raw: string | null | undefined, maxLen = 140): string {
  if (!raw || maxLen <= 0) return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";

  const jsonExtracted = tryExtractJsonSummary(trimmed);
  const cleaned = stripMarkdown(jsonExtracted ?? trimmed);
  if (!cleaned) return "";

  return clipAtBoundary(cleaned, maxLen);
}
