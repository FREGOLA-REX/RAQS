// What an answer rests on (platform design §166, from LangAlpha's per-turn sources): the datasets, research reports,
// documents, web pages and recorded results its turn read, each once, in the order first read. Read from the turn's own
// recorded calls; skills, memory and internal assets are how the agent works, not sources, and are left out.

import { work } from "../i18n/work.ts";

type Call = { name: string; arguments?: Record<string, unknown> };
export type TurnSource =
  | { kind: "dataset"; id: string; reads: number }
  | { kind: "report"; id: string; reads: number }
  | { kind: "document"; id: string; sections: string[]; reads: number }
  | { kind: "web"; url: string; reads: number }
  | { kind: "record"; id: string; reads: number }
  | { kind: "search"; query: string; reads: number };

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

function sourceOf(call: Call): TurnSource | undefined {
  const args = call.arguments ?? {};
  switch (call.name) {
    case "data_describe": { const id = text(args.dataset); return id ? { kind: "dataset", id, reads: 1 } : undefined; }
    case "study_inspect": case "report_read": { const id = text(args.study_id); return id ? { kind: "report", id, reads: 1 } : undefined; }
    case "resource_read": case "resource_outline": { const id = text(args.resource_id); const section = text(args.section); return id ? { kind: "document", id, sections: section ? [section] : [], reads: 1 } : undefined; }
    case "web_read": { const url = text(args.url); return /^https?:\/\//.test(url) ? { kind: "web", url, reads: 1 } : undefined; }
    case "artifact_read": case "result_view": { const id = text(args.artifact_id); return id ? { kind: "record", id: id.split(":")[0]!, reads: 1 } : undefined; }
    case "web_search": case "resource_search": { const query = text(args.query); return query ? { kind: "search", query, reads: 1 } : undefined; }
    default: return undefined;
  }
}

const keyOf = (source: TurnSource) => `${source.kind}:${"id" in source ? source.id : "url" in source ? source.url : source.query}`;

export function turnSources(calls: readonly Call[]): TurnSource[] {
  const found = new Map<string, TurnSource>();
  for (const call of calls) {
    const source = sourceOf(call);
    if (!source) continue;
    const key = keyOf(source), seen = found.get(key);
    if (!seen) { found.set(key, source); continue; }
    seen.reads += 1;
    if (seen.kind === "document" && source.kind === "document") for (const section of source.sections) if (!seen.sections.includes(section)) seen.sections.push(section);
  }
  return [...found.values()];
}

const NOUN: Record<TurnSource["kind"], (count: number) => string> = work.sources;

/** The sources in a line, by kind in a fixed order: "2 datasets · 1 research report · 3 web pages". */
export function sourcesLine(sources: readonly TurnSource[]): string {
  return (Object.keys(NOUN) as TurnSource["kind"][]).flatMap((kind) => {
    const count = sources.filter((source) => source.kind === kind).length;
    return count ? [NOUN[kind](count)] : [];
  }).join(" · ");
}
