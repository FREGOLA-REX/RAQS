// Candidate citation locations, not a semantic decision that a mention supports a claim.
import MarkdownIt from "markdown-it";

export type CitationCandidate = { reference: string; context: string };
export type CitationIdentity = CitationCandidate & { status: "known" | "unknown" | "unverifiable" };
const markdown = new MarkdownIt({ html: false, linkify: false });
// Read the entire identifier before looking it up. A valid-length prefix is not the authored identity.
const reference = /^(?:art|run|study|data)-[A-Za-z0-9_-]+(?::[A-Za-z0-9_~./%+-]+(?:\[\d+:\d+\])?)?$/;
const list = new RegExp(`\\[(${reference.source.slice(1, -1)}(?:\\s*[;,]\\s*${reference.source.slice(1, -1)})*)\\]`, "g");

function target(value: string): string | undefined {
  try { value = decodeURIComponent(value); } catch { return undefined; }
  if (value.startsWith("#evidence=")) value = value.slice("#evidence=".length);
  if (value.startsWith("/artifacts/art-")) value = value.slice("/artifacts/".length);
  return reference.test(value) ? value : undefined;
}

export function citationCandidates(answer: string): CitationCandidate[] {
  const found = new Map<string, CitationCandidate>();
  let quoted = 0;
  for (const block of markdown.parse(answer, {})) {
    if (block.type === "blockquote_open") quoted++;
    if (block.type === "blockquote_close") quoted--;
    if (quoted || block.type !== "inline" || !block.children) continue;
    const keep = (value: string) => {
      const named = target(value);
      if (named) found.set(`${named}\u0000${block.content}`, { reference: named, context: block.content });
    };
    let linked = false;
    for (const token of block.children) {
      if (token.type === "link_open") { linked = true; keep(String(token.attrGet("href") ?? "")); }
      else if (token.type === "link_close") linked = false;
      else if (!linked && token.type === "text") {
        // Evidence lists use bracketed, exact references. Plain identifiers and code remain mentions.
        for (const cited of token.content.matchAll(list)) {
          const items = cited[1]!.split(/[;,]\s*/).map(value => value.trim());
          if (items.length && items.every(value => Boolean(target(value)))) items.forEach(keep);
        }
      }
    }
  }
  return [...found.values()];
}

/** Successful native receipt metadata proves a known identity; absence from that frame proves nothing. */
export async function citationIdentities(answer: string, successfulReferences: readonly string[], lookup: (references: readonly string[]) => Promise<readonly { reference: string; status: CitationIdentity["status"] }[]>): Promise<CitationIdentity[]> {
  const candidates = citationCandidates(answer);
  if (!candidates.length) return [];
  const known = new Set(successfulReferences.flatMap(value => [value, value.split(":", 1)[0]!]));
  const missing = [...new Set(candidates.filter(item => !known.has(item.reference) && !known.has(item.reference.split(":", 1)[0]!)).map(item => item.reference))];
  const read = missing.length ? await Promise.resolve().then(() => lookup(missing)).catch(() => []) : [];
  const statuses = new Map(read.map(item => [item.reference, item.status]));
  return candidates.map(item => ({ ...item, status: known.has(item.reference) || known.has(item.reference.split(":", 1)[0]!) ? "known" : statuses.get(item.reference) ?? "unverifiable" }));
}
