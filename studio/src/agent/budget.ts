// Engine results sized for the model's context. A result within budget passes unchanged. One over budget is shortened
// largest part first: the parts of an object or a list share the budget equally, and a part smaller than its share
// keeps all of it, leaving the rest to the larger ones (water-filling). Short decisive fields (a finding, a figure, a
// handle) stay whole while bulk (a long series, a map with a key per stock) gives way. A long list keeps its head and
// tail with a count, a map with very many keys its first keys with a count, a long string its opening. This is a
// projection: original retention and exact recovery belong to each tool's owner, named in the note where available.

import type { JsonObject, JsonValue } from "../engine/client.ts";
import { Type } from "@earendil-works/pi-ai";

/** Characters of serialized JSON a single engine result may place in the model's context. */
export const RESULT_BUDGET = 16_000;

/** A useful share of a large part: below it a list keeps fewer items, and an object fewer of its large values, each
 * with more of itself, instead of every one cut to nothing. */
const USEFUL = 400;
/** Characters a shortened string keeps at least; below this a list or an object becomes a count. */
const STRING_FLOOR = 40;
/** Room for the note and the count markers. */
const NOTE_ROOM = 320;

export type Fitted = { text: string; trimmed: boolean; chars: number };

/** `note: false` leaves out the note telling the model how to read the rest, for a reader who cannot page. */
export function fitResult(value: JsonValue, budget = RESULT_BUDGET, { note = true } = {}): Fitted {
  if (!Number.isInteger(budget) || budget < 2) throw new RangeError("A JSON result budget must be an integer of at least 2 characters");
  const full = JSON.stringify(value);
  if (full.length <= budget) return { text: full, trimmed: false, chars: full.length };
  const sizes = new Map<object, number>();
  let text = "";
  // JSON's punctuation and the markers take room the shares do not count: fit to a smaller target until the whole fits.
  for (let target = budget - (note ? NOTE_ROOM : 0); target > STRING_FLOOR; target = Math.floor(target * 0.85)) {
    const shrunk = fit(value, target, sizes);
    text = JSON.stringify(note ? annotate(shrunk, full.length, value) : shrunk);
    if (text.length <= budget) return { text, trimmed: true, chars: full.length };
  }
  // The projection must remain parseable even when field names or escaping alone use the whole budget.
  text = JSON.stringify(note ? annotate({ omitted: true }, full.length, value) : { omitted: true });
  if (text.length > budget) {
    let label = "Result omitted at the context budget; read the original record.";
    while (JSON.stringify(label).length > budget) label = label.slice(0, -1);
    text = JSON.stringify(label);
  }
  return { text, trimmed: true, chars: full.length };
}

/** Serialized length, remembered per object so a large result is measured once. */
function sizeOf(value: JsonValue, sizes: Map<object, number>): number {
  if (value === null || typeof value !== "object") return JSON.stringify(value)?.length ?? 4;
  const known = sizes.get(value);
  if (known !== undefined) return known;
  const size = Array.isArray(value)
    ? 2 + value.reduce<number>((sum, item) => sum + sizeOf(item, sizes) + 1, 0)
    : 2 + Object.entries(value).reduce<number>((sum, [key, item]) => sum + JSON.stringify(key).length + 2 + sizeOf(item as JsonValue, sizes), 0);
  sizes.set(value, size);
  return size;
}

/** Each part's share of `total`: an equal share, where a part that needs less keeps what it needs and leaves the rest
 * to the larger ones. */
function shares(needs: number[], total: number): number[] {
  const given = new Array<number>(needs.length).fill(0);
  let left = total;
  const order = needs.map((need, index) => ({ need, index })).sort((a, b) => a.need - b.need);
  order.forEach(({ need, index }, position) => {
    given[index] = Math.min(need, left / (order.length - position));
    left -= given[index]!;
  });
  return given;
}

/** How many of `count` parts of mean size `mean` keep a useful share of `room`. */
function keptOf(count: number, mean: number, room: number): number {
  return Math.max(1, Math.min(count, Math.floor(room / (Math.min(mean, USEFUL) + 1))));
}

function fit(value: JsonValue, budget: number, sizes: Map<object, number>): JsonValue {
  if (sizeOf(value, sizes) <= budget) return value;
  if (typeof value === "string") {
    const keep = Math.max(STRING_FLOOR, Math.floor(budget) - 24);
    return keep >= value.length ? value : `${value.slice(0, keep)}…[+${value.length - keep} chars]`;
  }
  if (Array.isArray(value)) {
    if (budget < STRING_FLOOR) return `[list of ${value.length} items omitted]`;
    const kept = keptOf(value.length, sizeOf(value, sizes) / value.length, budget - 48);
    const head = kept < value.length ? Math.ceil(kept * 0.7) : kept;
    const chosen = [...value.slice(0, head), ...value.slice(value.length - (kept - head))];
    const given = shares(chosen.map((item) => sizeOf(item, sizes)), budget - 2 - chosen.length - (kept < value.length ? 48 : 0));
    const items = chosen.map((item, index) => fit(item, given[index]!, sizes));
    return kept < value.length ? [...items.slice(0, head), `…[${value.length - kept} of ${value.length} items omitted]`, ...items.slice(head)] : items;
  }
  if (value && typeof value === "object") {
    const all = Object.entries(value) as [string, JsonValue][];
    if (budget < STRING_FLOOR) return `{object with ${all.length} fields omitted}`;
    let entries = all;
    // Many small fields still have irreducible key/punctuation cost. Leave useful room for their values and count
    // omitted fields instead of giving every field a negative share or slicing the serialized object afterwards.
    while (entries.length > 1 && entries.reduce((sum, [key, item]) => sum + JSON.stringify(key).length + 2 + Math.min(sizeOf(item, sizes), STRING_FLOOR), 2) > budget - 100) entries = entries.slice(0, Math.ceil(entries.length / 2));
    const wide = all.slice(entries.length).map(([key]) => key);
    // Small fields always stay. Of the large values, as many as keep a useful share each, in order: a record keeps
    // every field, while a map with a key per stock or date keeps its first keys and counts the rest.
    const large = entries.filter(([, item]) => sizeOf(item, sizes) > USEFUL).map(([key]) => key);
    let keep = large.length;
    for (;;) {
      const dropped = new Set([...wide, ...large.slice(keep)]);
      const chosen = entries.filter(([key]) => !dropped.has(key));
      const keys = chosen.reduce((sum, [key]) => sum + JSON.stringify(key).length + 2, 0);
      const given = shares(chosen.map(([, item]) => sizeOf(item, sizes)), budget - 2 - keys - (dropped.size ? 64 : 0));
      const thinnest = Math.min(...chosen.map(([key], index) => (large.includes(key) ? given[index]! : Infinity)));
      if (keep > 1 && thinnest < USEFUL) {
        keep = Math.ceil(keep / 2);
        continue;
      }
      const out: JsonObject = Object.fromEntries(chosen.map(([key, item], index) => [key, fit(item, given[index]!, sizes)]));
      if (dropped.size) {
        const names = [...dropped];
        out["…"] = `${names.length} more fields omitted (${names.length > 1 ? `${names[0]!.slice(0, 80)} … ${names.at(-1)!.slice(0, 80)}` : names[0]!.slice(0, 80)})`;
      }
      return out;
    }
  }
  return value;
}

/** Say what was shortened and where the full record is, using the handles the result itself carries. */
function annotate(shrunk: JsonValue, chars: number, original: JsonValue): JsonValue {
  const handles = original && typeof original === "object" && !Array.isArray(original) ? (original as JsonObject) : {};
  const artifact = typeof handles.artifact_id === "string" ? handles.artifact_id : typeof handles.evidence_ref === "string" ? handles.evidence_ref : undefined;
  const note =
    `Shortened from ${chars} characters; the largest parts are shortened first: long lists show their head and tail, maps with many keys their first keys, long texts their opening. ` +
    (artifact ? `Read exact sections of the full record with artifact_read (artifact_id ${artifact}, section, offset).` : "Use the tool's paging or section arguments for the rest.");
  const identity = Object.fromEntries(["artifact_id", "evidence_ref"].flatMap((key) => typeof handles[key] === "string" ? [[key, handles[key]]] : []));
  return shrunk && typeof shrunk === "object" && !Array.isArray(shrunk) ? { ...shrunk, ...identity, _shortened: note } : { _shortened: note, value: shrunk, ...identity };
}

/** One page of a long text, with where the rest starts; readers page with offset instead of receiving everything. */
export function pageText(text: string, offset = 0, limit = 12_000): { text: string; offset: number; total: number; next_offset: number | null } {
  const end = Math.min(text.length, offset + limit);
  return { text: text.slice(offset, end), offset, total: text.length, next_offset: end < text.length ? end : null };
}

export const textReadFields = {
  offset: Type.Optional(Type.Integer({ minimum: 0, description: "Exact character cursor returned by the previous page or search" })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20_000 })),
  keyword: Type.Optional(Type.String({ minLength: 1, maxLength: 200, description: "Literal case-sensitive text to find; never a regular expression" })),
  context: Type.Optional(Type.Integer({ minimum: 0, maximum: 5, description: "Lines around a keyword hit, default 2" })),
  from_line: Type.Optional(Type.Integer({ minimum: 1, description: "First original line, one-based" })),
  to_line: Type.Optional(Type.Integer({ minimum: 1, description: "Last original line, inclusive" })),
};
export type TextReadArgs = { offset?: number; limit?: number; keyword?: string; context?: number; from_line?: number; to_line?: number };

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) starts.push(at + 1);
  return starts;
}

function lineAt(starts: number[], offset: number): number {
  let low = 0, high = starts.length;
  while (low + 1 < high) { const mid = (low + high) >>> 1; if (starts[mid]! <= offset) low = mid; else high = mid; }
  return low;
}

/** An outline quotes original headings; it never invents an interpretation of omitted text. */
export function textOutline(text: string): JsonObject {
  const headings: { line: number; offset: number; title: string }[] = [];
  let offset = 0, line = 1;
  for (const value of text.split("\n")) {
    if (/^\s{0,3}#{1,6}\s+\S/.test(value) || /^[A-Z][^.!?\n]{0,100}:\s*$/.test(value)) headings.push({ line, offset, title: value.length > 120 ? `${value.slice(0, 119)}…` : value });
    offset += value.length + 1; line++;
  }
  let count = Math.min(12, headings.length);
  const sample = () => count === 1 ? [headings[0]!] : Array.from({ length: count }, (_, index) => headings[Math.round(index * (headings.length - 1) / (count - 1))]!);
  let items = count ? sample() : [];
  while (JSON.stringify(items).length > 2000 && count > 1) { count = Math.max(1, Math.floor(count / 2)); items = sample(); }
  return { total: headings.length, items, omitted: headings.length - items.length };
}

/** The owner retains the original; the model gets a preview, original headings and the exact reader identity. */
export function compactText(text: string, reader: string, budget = RESULT_BUDGET): string {
  if (text.length <= budget) return text;
  const note = `\n[Shortened from ${text.length} characters. Read the original with ${reader}; use keyword with context, from_line/to_line, or offset pages. Read relevant omitted evidence before synthesizing it.]\nOriginal headings: ${JSON.stringify(textOutline(text))}`;
  if (note.length >= budget) throw new RangeError("The text projection budget cannot fit its reader and outline");
  return text.slice(0, budget - note.length) + note;
}

/** Read exact original text under a serialized-result budget. Search context is a quoted excerpt, never a summary. */
export function readText(text: string, args: TextReadArgs = {}, meta: JsonObject = {}, budget = RESULT_BUDGET): JsonObject {
  if (args.keyword !== undefined && (args.from_line !== undefined || args.to_line !== undefined)) throw new Error("Choose keyword search or a line range");
  const starts = lineStarts(text);
  const totalLines = starts.length;
  const offset = args.offset ?? 0;
  if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(args.limit ?? 12000) || (args.limit ?? 12000) < 1 || (args.limit ?? 12000) > 20_000) throw new Error("Text offset must be nonnegative and limit must be between 1 and 20000");
  if (args.keyword !== undefined) {
    const keyword = args.keyword;
    const context = args.context ?? 2;
    if (!keyword.length || keyword.length > 200 || !Number.isInteger(context) || context < 0 || context > 5) throw new Error("Search needs a literal keyword of 1–200 characters and 0–5 context lines");
    const positions: number[] = [];
    for (let at = text.indexOf(keyword); at >= 0; at = text.indexOf(keyword, at + 1)) positions.push(at);
    const body: JsonObject = { ...meta, mode: "search", keyword, total: text.length, total_lines: totalLines, total_matches: positions.length, offset, hits: [], next_offset: null };
    const hits = body.hits as JsonObject[];
    let index = positions.findIndex((at) => at >= offset);
    if (index < 0) return body;
    while (index < positions.length && hits.length < 10) {
      const at = positions[index]!;
      const line = lineAt(starts, at);
      const wantedStart = starts[Math.max(0, line - context)]!;
      const wantedEnd = starts[Math.min(totalLines, lineAt(starts, at + keyword.length - 1) + context + 1)] ?? text.length;
      let room = Math.min(args.limit ?? 4000, 4000);
      let hit: JsonObject, served: number;
      for (;;) {
        const begin = Math.max(wantedStart, at - Math.floor(room / 2));
        const end = Math.min(wantedEnd, at + keyword.length + Math.floor(room / 2));
        served = index;
        while (served < positions.length && positions[served]! + keyword.length <= end) served++;
        hit = { match_offset: at, match_count: served - index, text_offset: begin, end_offset: end, from_line: lineAt(starts, begin) + 1, to_line: lineAt(starts, Math.max(begin, end - 1)) + 1, text: text.slice(begin, end), context_cropped: begin > wantedStart || end < wantedEnd };
        const next = served < positions.length ? positions[served]! : null;
        if (JSON.stringify({ ...body, hits: [...hits, hit], next_offset: next }).length <= budget) break;
        if (room === 0 && !hits.length) throw new RangeError("The search metadata and literal hit exceed the result budget");
        if (hits.length) { body.next_offset = at; return body; }
        room = Math.floor(room / 2);
      }
      hits.push(hit!); index = served!;
    }
    body.next_offset = index < positions.length ? positions[index]! : null;
    return body;
  }
  const first = args.from_line ?? 1, last = args.to_line ?? totalLines;
  if (!Number.isInteger(first) || !Number.isInteger(last) || first < 1 || last < first) throw new Error("Line ranges are one-based and increasing");
  const end = starts[last] ?? text.length;
  const begin = Math.min(end, Math.max(starts[first - 1] ?? text.length, Math.min(offset, text.length)));
  const base = { ...meta, ...(args.from_line !== undefined || args.to_line !== undefined ? { from_line: first, to_line: last } : {}), offset: begin, total: text.length, total_lines: totalLines };
  let low = 0, high = Math.max(0, Math.min(end - begin, args.limit ?? 12000));
  const page = (count: number) => ({ ...base, text: text.slice(begin, begin + count), next_offset: begin + count < end ? begin + count : null });
  while (low < high) { const mid = Math.ceil((low + high) / 2); if (JSON.stringify(page(mid)).length <= budget) low = mid; else high = mid - 1; }
  if (JSON.stringify(page(low)).length > budget || (low === 0 && begin < end)) throw new RangeError("The reader metadata exceeds its result budget");
  return page(low);
}
