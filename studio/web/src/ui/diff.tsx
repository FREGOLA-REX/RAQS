// Line differences between two versions of a text, as a reviewer reads them: removed lines, added lines, and the lines
// around each change; long unchanged stretches fold.

import { useState } from "react";
import { ui } from "../i18n/ui.ts";

export type DiffLine = { kind: "same" | "add" | "del"; text: string };

/** Lines beyond which the comparison falls back to "replaced in full" rather than a line-by-line table. */
const MAX_LINES = 4000;
/** Unchanged lines shown on each side of a change. */
const CONTEXT = 3;

/** A longest-common-subsequence diff of two texts by line. */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = before.split("\n");
  const b = after.split("\n");
  if (a.length * b.length > MAX_LINES * MAX_LINES / 4) {
    return [...a.map((text) => ({ kind: "del" as const, text })), ...b.map((text) => ({ kind: "add" as const, text }))];
  }
  // lengths[i][j]: the common subsequence length of a[i..] and b[j..].
  const lengths = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lengths[i]![j] = a[i] === b[j] ? lengths[i + 1]![j + 1]! + 1 : Math.max(lengths[i + 1]![j]!, lengths[i]![j + 1]!);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ kind: "same", text: a[i]! });
      i++;
      j++;
    } else if (lengths[i + 1]![j]! >= lengths[i]![j + 1]!) {
      out.push({ kind: "del", text: a[i++]! });
    } else {
      out.push({ kind: "add", text: b[j++]! });
    }
  }
  while (i < a.length) out.push({ kind: "del", text: a[i++]! });
  while (j < b.length) out.push({ kind: "add", text: b[j++]! });
  return out;
}

/** How many lines a change adds and removes. */
export function diffCounts(lines: readonly DiffLine[]): { added: number; removed: number } {
  return { added: lines.filter((line) => line.kind === "add").length, removed: lines.filter((line) => line.kind === "del").length };
}

/** A diff with unchanged stretches folded to their context; a fold opens on click. */
export function DiffView({ before, after }: { before: string; after: string }) {
  const lines = diffLines(before, after);
  const [open, setOpen] = useState<Set<number>>(new Set());
  const near = (index: number) => lines.slice(Math.max(0, index - CONTEXT), index + CONTEXT + 1).some((line) => line.kind !== "same");
  const rows: ({ line: DiffLine; index: number } | { fold: number; count: number })[] = [];
  for (let index = 0; index < lines.length; index++) {
    if (lines[index]!.kind !== "same" || near(index) || open.has(index)) {
      rows.push({ line: lines[index]!, index });
      continue;
    }
    const start = index;
    while (index < lines.length && lines[index]!.kind === "same" && !near(index) && !open.has(index)) index++;
    rows.push({ fold: start, count: index - start });
    index--;
  }
  const { added, removed } = diffCounts(lines);
  if (!added && !removed) return <div className="faint">{ui.diff.noChanges}</div>;
  return (
    <div className="diff">
      <div className="diff-summary faint">
        <span className="diff-added">+{added}</span> <span className="diff-removed">−{removed}</span> {ui.diff.lines}
      </div>
      <div className="diff-body">
        {rows.map((row) =>
          "fold" in row ? (
            <button key={`fold-${row.fold}`} className="diff-fold" onClick={() => setOpen(new Set([...open, ...Array.from({ length: row.count }, (_, k) => row.fold + k)]))}>
              {ui.diff.unchanged(row.count)}
            </button>
          ) : (
            <div key={row.index} className={`diff-line ${row.line.kind}`}>
              <span className="diff-mark">{row.line.kind === "add" ? "+" : row.line.kind === "del" ? "−" : " "}</span>
              <span className="diff-text">{row.line.text || " "}</span>
            </div>
          ),
        )}
      </div>
    </div>
  );
}

/** A change to prose (an agent's rules, a handoff) as a reader follows it: the text in its order, sentences the change
 * adds marked, sentences it removes struck through, the rest as they were. */
const sentences = (text: string) => text.split(/(?<=[.!?。！？;；])\s+|\n+/u).map((part) => part.trim()).filter(Boolean);

/** A prose change sentence by sentence. */
export const proseLines = (before: string, after: string) => diffLines(sentences(before).join("\n"), sentences(after).join("\n"));

export function ProseDiff({ before, after }: { before: string; after: string }) {
  const lines = proseLines(before, after);
  return (
    <div className="prose-diff">
      {lines.map((line, index) => (
        <span key={index} className={`prose-${line.kind}`}>
          {line.text}{" "}
        </span>
      ))}
    </div>
  );
}
